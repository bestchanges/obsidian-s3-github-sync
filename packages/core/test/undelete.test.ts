import { describe, expect, it } from "vitest";
import {
  Snapshot,
  SnapshotEntry,
  StoredVersion,
  defaultRestoreVersion,
  emptiedRestoreVersion,
  extractLinkPaths,
  findPlaceholders,
  foldDeltas,
  groupDeleteEvents,
  isBlankContent,
  listDeletedFiles,
  mergePlaceholderText,
  resolveLinkPath,
  restoredName,
} from "../src";

const live = (rev: number, at?: string, by = "dev-a"): SnapshotEntry =>
  ({ hash: "md5:x", size: 10, mtime: "2026-01-01T00:00:00Z", rev, by, ...(at ? { at } : {}) }) as SnapshotEntry;
const tomb = (rev: number, at?: string, by = "dev-a", renamedTo?: string): SnapshotEntry =>
  ({ deleted: true, rev, by, ...(at ? { at } : {}), ...(renamedTo ? { renamedTo } : {}) }) as SnapshotEntry;
const snap = (files: Record<string, SnapshotEntry>): Snapshot => ({
  schemaVersion: 1,
  revision: Math.max(0, ...Object.values(files).map((e) => e.rev)),
  updatedAt: "",
  files,
});

describe("listDeletedFiles", () => {
  it("lists plain deletes newest first and skips renames", () => {
    const out = listDeletedFiles(
      snap({
        "a.md": tomb(5, "2026-12-20T06:37:00Z"),
        "b.md": tomb(7, "2026-12-20T07:00:00Z"),
        "old.md": tomb(8, "2026-12-20T08:00:00Z", "dev-a", "new.md"),
        "new.md": live(8, "2026-12-20T08:00:00Z"),
        "keep.md": live(3),
      }),
    );
    expect(out.map((f) => f.path)).toEqual(["b.md", "a.md"]);
    expect(out[1]).toEqual({ path: "a.md", rev: 5, at: "2026-12-20T06:37:00Z", by: "dev-a" });
  });

  it("skips a tombstone whose canonical name is live (case-only rename leftover)", () => {
    const out = listDeletedFiles(snap({ "Note.md": tomb(4, "2026-01-01T00:00:00Z"), "note.md": live(4) }));
    expect(out).toEqual([]);
  });

  it("delete-then-recreate is not listed; recreate-then-delete is listed once at the newest rev", () => {
    const deltas = [
      { rev: 1, by: "d", at: "2026-01-01T00:00:00Z", files: { "x.md": { hash: "md5:1", size: 1, mtime: "" } } },
      { rev: 2, by: "d", at: "2026-01-02T00:00:00Z", files: { "x.md": { deleted: true as const } } },
      { rev: 3, by: "d", at: "2026-01-03T00:00:00Z", files: { "x.md": { hash: "md5:2", size: 1, mtime: "" } } },
    ];
    expect(listDeletedFiles(foldDeltas(null, deltas))).toEqual([]);
    const again = [...deltas, { rev: 4, by: "d", at: "2026-01-04T00:00:00Z", files: { "x.md": { deleted: true as const } } }];
    expect(listDeletedFiles(foldDeltas(null, again))).toEqual([
      { path: "x.md", rev: 4, at: "2026-01-04T00:00:00Z", by: "d" },
    ]);
  });

  it("gives a legacy tombstone (no at) the next newer entry's time as an upper bound", () => {
    const out = listDeletedFiles(
      snap({ "old.md": tomb(2), "later.md": live(9, "2026-03-01T00:00:00Z"), "mid.md": live(5, "2026-02-01T00:00:00Z") }),
    );
    expect(out).toEqual([{ path: "old.md", rev: 2, by: "dev-a", before: "2026-02-01T00:00:00Z" }]);
  });

  it("honours the exclusion callback", () => {
    const out = listDeletedFiles(snap({ "private/a.md": tomb(2, "2026-01-01T00:00:00Z"), "b.md": tomb(3, "2026-01-01T00:00:00Z") }), (p) =>
      p.startsWith("private/"),
    );
    expect(out.map((f) => f.path)).toEqual(["b.md"]);
  });
});

describe("groupDeleteEvents", () => {
  const f = (path: string, rev: number, at: string, by = "phone") => ({ path, rev, at, by });

  it("puts one rev in one event, files sorted by path", () => {
    const ev = groupDeleteEvents([f("n/_files/img.png", 12465, "2026-12-20T06:37:54Z"), f("n/note.md", 12465, "2026-12-20T06:37:54Z")]);
    expect(ev).toHaveLength(1);
    expect(ev[0].files.map((x) => x.path)).toEqual(["n/_files/img.png", "n/note.md"]);
    expect(ev[0].id).toBe("rev-12465");
  });

  it("joins same-device events within 60 s and keeps others apart", () => {
    const ev = groupDeleteEvents([
      f("c.md", 30, "2026-12-20T10:00:50Z"),
      f("b.md", 29, "2026-12-20T10:00:00Z"), // 50 s before → joined
      f("a.md", 28, "2026-12-20T09:58:00Z"), // 120 s before b → separate
      f("z.md", 27, "2026-12-20T09:57:59Z", "laptop"), // other device → separate
    ]);
    expect(ev.map((e) => e.files.map((x) => x.path))).toEqual([["b.md", "c.md"], ["a.md"], ["z.md"]]);
    expect(ev[0].rev).toBe(30);
  });
});

describe("restore versions", () => {
  const v = (id: string, at: string, size: number, isLatest = false): StoredVersion => ({
    versionId: id,
    at: new Date(at),
    size,
    hash: "md5:x",
    isLatest,
  });

  it("restores the latest version of a deleted file", () => {
    expect(defaultRestoreVersion([v("1", "2026-01-01", 5), v("2", "2026-01-02", 7, true)])?.versionId).toBe("2");
  });

  it("finds the newest non-empty version under an empty placeholder (case B)", () => {
    const vs = [v("3", "2026-01-03", 0, true), v("2", "2026-01-02", 7), v("1", "2026-01-01", 5)];
    expect(emptiedRestoreVersion(vs)?.versionId).toBe("2");
    expect(defaultRestoreVersion(vs)?.versionId).toBe("2");
    expect(emptiedRestoreVersion([v("1", "2026-01-01", 5, true)])).toBeUndefined();
  });
});

describe("placeholders", () => {
  const enc = (s: string) => new TextEncoder().encode(s);

  it("treats empty and whitespace-only text as blank", () => {
    expect(isBlankContent(enc(""))).toBe(true);
    expect(isBlankContent(enc(" \n\t\r\n"))).toBe(true);
    expect(isBlankContent(enc("\n x"))).toBe(false);
  });

  it("offers only same-named files created after the delete", () => {
    const deleted = { path: "people/contacts/Надя.md", at: "2026-12-20T06:37:54Z" };
    const after = Date.parse("2026-12-20T07:00:00Z");
    const before = Date.parse("2026-12-01T00:00:00Z");
    const out = findPlaceholders(deleted, [
      { path: "Надя.md", createdMs: after, blank: true }, // A: root
      { path: "people/contacts/надя.md", createdMs: after, blank: true }, // B: same path, other case
      { path: "archive/Надя.md", createdMs: before, blank: false }, // a real older note
      { path: "Other.md", createdMs: after, blank: true },
    ]);
    expect(out.map((p) => [p.path, p.samePath])).toEqual([
      ["people/contacts/надя.md", true],
      ["Надя.md", false],
    ]);
  });

  it("offers nothing when the delete time is unknown", () => {
    expect(findPlaceholders({ path: "a.md" }, [{ path: "a.md", createdMs: Date.now(), blank: true }])).toEqual([]);
  });
});

describe("mergePlaceholderText", () => {
  it("appends the body under a rule and adds missing frontmatter keys only", () => {
    const original = "---\ntags:\n  - a\nbirthday: 1990-01-01\n---\n# Name\n\nText.\n";
    const placeholder = "---\nbirthday: 2000-01-01\nphone: \"123\"\n---\nTyped later.\n";
    expect(mergePlaceholderText(original, placeholder)).toBe(
      "---\ntags:\n  - a\nbirthday: 1990-01-01\nphone: \"123\"\n---\n# Name\n\nText.\n\n---\n\nTyped later.\n",
    );
  });

  it("keeps the original's frontmatter verbatim when no key is added", () => {
    const original = "---\na: 1 # comment\n---\nBody\n";
    expect(mergePlaceholderText(original, "more")).toBe("---\na: 1 # comment\n---\nBody\n\n---\n\nmore\n");
    expect(mergePlaceholderText(original, "  \n")).toBe(original);
  });

  it("works without frontmatter on either side", () => {
    expect(mergePlaceholderText("", "x")).toBe("---\n\nx\n");
    expect(mergePlaceholderText("Body", "---\nk: v\n---\n")).toBe("---\nk: v\n---\nBody");
  });
});

describe("links", () => {
  const paths = ["people/contacts/Note.md", "people/contacts/_files/img.png", "other/_files/img.png", "Note.md"];

  it("resolves exact, relative, then shortest basename", () => {
    expect(resolveLinkPath("people/contacts/Note", "x.md", paths)).toBe("people/contacts/Note.md");
    expect(resolveLinkPath("_files/img.png", "people/contacts/Note.md", paths)).toBe("people/contacts/_files/img.png");
    // a bare name is ambiguous here: Obsidian's shortest-path tiebreak picks the shorter one
    expect(resolveLinkPath("img.png", "people/contacts/Note.md", paths)).toBe("other/_files/img.png");
    expect(resolveLinkPath("note", "elsewhere/a.md", paths)).toBe("Note.md");
    expect(resolveLinkPath("missing", "a.md", paths)).toBeNull();
  });

  it("extracts wiki and markdown links, skipping URLs", () => {
    const text = "![[Pasted image 1.png]] [[Note#h|alias]] [t](sub/x.md) ![](https://e.com/a.png) ![](<a b.png>)";
    expect(extractLinkPaths(text).sort()).toEqual(["Note", "Pasted image 1.png", "a b.png", "sub/x.md"].sort());
  });
});

describe("restoredName", () => {
  it("adds a dated suffix before the extension", () => {
    const d = new Date(2026, 11, 21);
    expect(restoredName("a/b/Note.md", d)).toBe("a/b/Note (restored 2026-12-21).md");
    expect(restoredName("Makefile", d)).toBe("Makefile (restored 2026-12-21)");
  });
});
