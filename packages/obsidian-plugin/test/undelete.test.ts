import { describe, expect, it } from "vitest";
import {
  decodeJsonGz,
  decodeText,
  encodeText,
  InMemoryStorage,
  loadRemoteState,
  parseDelta,
  type Delta,
} from "@vault-sync/core";
import { SyncEngine, SyncState } from "../src/engine";
import { Undeleter, type UndeleteHost, type UndeleteRow } from "../src/undelete";

/**
 * Undelete (Undelete Design.md) end to end: two devices on one versioned in-memory bucket. A note
 * and its embedded image are deleted on the laptop; on the phone the user then clicks a dead link,
 * which makes Obsidian create an empty placeholder note in the vault root (§7.1). The phone restores
 * through the Undeleter, the engine pushes, and the laptop pulls.
 */

const NOTE = "people/contacts/Nadya.md";
const IMG = "people/contacts/_files/Pasted image 1.png";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);

function makeVault(disk: Map<string, Uint8Array>, ctimes: Map<string, number>) {
  const dirs = new Set<string>();
  const mtimes = new Map<string, number>();
  const parentsOf = (p: string) => {
    const parts = p.split("/").slice(0, -1);
    return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  };
  for (const p of disk.keys()) for (const d of parentsOf(p)) dirs.add(d);
  const vault = {
    configDir: ".obsidian",
    getFiles: () =>
      [...disk.keys()].map((p) => ({ path: p, stat: { mtime: mtimes.get(p) ?? 1, size: disk.get(p)!.byteLength } })),
    adapter: {
      list: async (dir: string) => ({
        files: [...disk.keys()].filter((p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") === (dir === "/" ? "" : dir)),
        folders: [...dirs].filter((d) => d.slice(0, Math.max(0, d.lastIndexOf("/"))) === dir && d !== dir),
      }),
      stat: async (p: string) =>
        disk.has(p)
          ? { type: "file", mtime: mtimes.get(p) ?? 1, size: disk.get(p)!.byteLength, ctime: ctimes.get(p) ?? 1 }
          : dirs.has(p)
            ? { type: "folder", mtime: 1, size: 0 }
            : null,
      readBinary: async (p: string) => {
        const b = disk.get(p)!;
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      exists: async (p: string) => disk.has(p) || dirs.has(p),
      writeBinary: async (p: string, data: ArrayBuffer, opts?: { mtime?: number }) => {
        disk.set(p, new Uint8Array(data));
        for (const d of parentsOf(p)) dirs.add(d);
        mtimes.set(p, opts?.mtime ?? Date.now());
      },
      mkdir: async (d: string) => void dirs.add(d),
      remove: async (p: string) => void disk.delete(p),
      rmdir: async (d: string) => void dirs.delete(d),
    },
  };
  return { vault, mtimes };
}

interface Device {
  engine: SyncEngine;
  disk: Map<string, Uint8Array>;
  ctimes: Map<string, number>;
  edit(path: string, content: string | Uint8Array): void;
  remove(path: string): void;
  host(log?: string[]): UndeleteHost & { trashed: string[]; retargeted: [string, string][] };
}

function device(storage: InMemoryStorage, id: string, files: Record<string, string | Uint8Array> = {}): Device {
  const disk = new Map<string, Uint8Array>(
    Object.entries(files).map(([p, c]) => [p, typeof c === "string" ? encodeText(c) : c]),
  );
  const ctimes = new Map<string, number>([...disk.keys()].map((p) => [p, 1]));
  const { vault, mtimes } = makeVault(disk, ctimes);
  const state: SyncState = { lastSyncedRev: 0, files: {} };
  const engine = new SyncEngine(vault as any, storage, state, {
    deviceId: id,
    selfDir: ".obsidian/plugins/vault-s3-sync",
    excludedFolders: ["private"],
    concurrency: 4,
    maxDownloadBytes: 0,
    verbose: false,
    log: () => {},
    onStateChanged: async () => {},
  });
  for (const p of disk.keys()) engine.markDirty(p);
  const write = (path: string, bytes: Uint8Array) => {
    engine.applying.clear();
    if (!disk.has(path)) ctimes.set(path, Date.now() + 1); // strictly after anything already pushed
    disk.set(path, bytes);
    mtimes.set(path, Date.now());
  };
  return {
    engine,
    disk,
    ctimes,
    edit(path, content) {
      write(path, typeof content === "string" ? encodeText(content) : content);
      engine.markDirty(path);
    },
    remove(path) {
      engine.applying.clear();
      disk.delete(path);
      engine.markDirty(path);
    },
    host(log = []) {
      const trashed: string[] = [];
      const retargeted: [string, string][] = [];
      return {
        trashed,
        retargeted,
        storage,
        isExcluded: (p) => engine.isExcluded(p),
        listLocal: () => [...disk.keys()].map((p) => ({ path: p, ctime: ctimes.get(p) ?? 1, size: disk.get(p)!.byteLength })),
        readLocal: async (p) => disk.get(p) ?? null,
        create: async (p, bytes) => {
          if (disk.has(p)) throw new Error(`exists: ${p}`);
          write(p, bytes);
        },
        overwrite: async (p, bytes) => write(p, bytes),
        trash: async (p) => {
          trashed.push(p);
          engine.applying.clear();
          disk.delete(p);
        },
        retarget: async (from, to) => void retargeted.push([from, to]),
        markDirty: (p) => engine.markDirty(p),
        log: (_level, msg) => void log.push(msg),
        now: () => new Date(2026, 11, 21),
      };
    },
  };
}

async function deltas(storage: InMemoryStorage): Promise<Delta[]> {
  const keys = (await storage.list("deltas/")).map((o) => o.key).sort();
  const out: Delta[] = [];
  for (const k of keys) out.push(parseDelta(decodeJsonGz((await storage.get(k))!.body)));
  return out;
}

const ORIGINAL = "---\ntags:\n  - человек\n---\n# Nadya\n\n![[Pasted image 1.png]]\n";

/** laptop + phone, both holding the note, the image and a note that links to it; then the laptop
 * deletes the note and the image in one push. */
async function scenario() {
  const storage = new InMemoryStorage();
  const laptop = device(storage, "laptop", {
    [NOTE]: ORIGINAL,
    [IMG]: PNG,
    "diary/2026-12-19.md": "Met [[Nadya]].\n",
    "private/secret.md": "local only\n",
  });
  await laptop.engine.sync();
  const phone = device(storage, "phone");
  await phone.engine.sync();
  expect(phone.disk.has(NOTE)).toBe(true);

  laptop.remove(NOTE);
  laptop.remove(IMG);
  laptop.remove("private/secret.md"); // excluded: never published, never listed
  await laptop.engine.sync();
  await phone.engine.sync();
  expect(phone.disk.has(NOTE)).toBe(false);
  expect(phone.disk.has(IMG)).toBe(false);
  return { storage, laptop, phone };
}

const rowsOf = (events: { files: UndeleteRow[] }[]) => events.flatMap((e) => e.files);

describe("undelete: listing", () => {
  it("lists the note and its image as one delete event, by the device that deleted them", async () => {
    const { phone } = await scenario();
    const u = new Undeleter(phone.host());
    const { events } = await u.load();
    expect(events).toHaveLength(1);
    expect(events[0].by).toBe("laptop");
    expect(events[0].files.map((f) => f.path)).toEqual([NOTE, IMG]);
  });

  it("restores the last content and finds the deleted image the note embeds", async () => {
    const { phone } = await scenario();
    const u = new Undeleter(phone.host());
    const listing = await u.load();
    const note = rowsOf(listing.events).find((f) => f.path === NOTE)!;
    const { restore } = await u.versions(NOTE);
    const text = decodeText((await u.content(NOTE, restore!))!);
    expect(text).toBe(ORIGINAL);
    expect(u.linkedDeleted(NOTE, text, listing).map((f) => f.path)).toEqual([IMG]);
    expect(note.at).toBeTruthy();
  });
});

describe("undelete: restore with an empty placeholder in another folder (§7.1 case A)", () => {
  it("brings both files back, removes the placeholder, and the laptop ends up with the original", async () => {
    const { storage, laptop, phone } = await scenario();
    // The user clicks [[Nadya]] in the diary: Obsidian creates an empty note in the vault root,
    // and it syncs before the user notices.
    phone.edit("Nadya.md", "");
    await phone.engine.sync();
    await laptop.engine.sync();
    expect(laptop.disk.get("Nadya.md")?.byteLength).toBe(0);

    const host = phone.host();
    const u = new Undeleter(host);
    const listing = await u.load();
    const note = rowsOf(listing.events).find((f) => f.path === NOTE)!;
    const placeholders = await u.placeholders(note);
    expect(placeholders).toEqual([
      expect.objectContaining({ path: "Nadya.md", blank: true, samePath: false, local: true }),
    ]);

    const before = (await deltas(storage)).length;
    const report = await u.restore({
      files: [{ path: NOTE }, { path: IMG }],
      removePlaceholders: [{ path: "Nadya.md", replacedBy: NOTE }],
    });
    expect(report.outcomes.map((o) => o.status)).toEqual(["restored", "restored"]);
    expect(report.removed).toEqual(["Nadya.md"]);
    expect(host.retargeted).toEqual([["Nadya.md", NOTE]]);

    await phone.engine.sync();
    const pushed = (await deltas(storage)).slice(before);
    expect(pushed).toHaveLength(1); // one delta: original + image back, placeholder gone
    const entries = pushed[0].files;
    expect(Object.keys(entries).sort()).toEqual(["Nadya.md", IMG, NOTE].sort());
    expect("deleted" in entries["Nadya.md"]).toBe(true);
    expect("deleted" in entries[NOTE]).toBe(false);

    await laptop.engine.sync();
    expect(decodeText(laptop.disk.get(NOTE)!)).toBe(ORIGINAL);
    expect([...laptop.disk.get(IMG)!]).toEqual([...PNG]);
    expect(laptop.disk.has("Nadya.md")).toBe(false);

    // and the list no longer offers them
    const after = await new Undeleter(phone.host()).load();
    expect(rowsOf(after.events).map((f) => f.path)).toEqual(["Nadya.md"]);
  });

  it("finds a placeholder that only exists on this device (not pushed yet)", async () => {
    const { phone } = await scenario();
    phone.edit("Nadya.md", "\n"); // whitespace counts as empty
    const u = new Undeleter(phone.host());
    const note = rowsOf((await u.load()).events).find((f) => f.path === NOTE)!;
    expect(await u.placeholders(note)).toEqual([expect.objectContaining({ path: "Nadya.md", blank: true, local: true })]);
  });

  it("never offers a same-named note that existed before the delete", async () => {
    const storage = new InMemoryStorage();
    const laptop = device(storage, "laptop", { [NOTE]: ORIGINAL, "archive/Nadya.md": "older note\n" });
    await laptop.engine.sync();
    laptop.remove(NOTE);
    await laptop.engine.sync();
    const u = new Undeleter(laptop.host());
    const note = rowsOf((await u.load()).events).find((f) => f.path === NOTE)!;
    expect(await u.placeholders(note)).toEqual([]);
  });
});

describe("undelete: a placeholder with text (§7.1 case C)", () => {
  it("keeps both by default; moving the text merges it and removes the placeholder", async () => {
    const { phone } = await scenario();
    phone.edit("Nadya.md", "---\nphone: \"123\"\n---\nTyped into the placeholder.\n");
    const u = new Undeleter(phone.host());
    const note = rowsOf((await u.load()).events).find((f) => f.path === NOTE)!;
    const [p] = await u.placeholders(note);
    expect(p).toEqual(expect.objectContaining({ path: "Nadya.md", blank: false }));
    expect(p.text).toContain("Typed into");

    const report = await u.restore({ files: [{ path: NOTE }], mergePlaceholder: { placeholder: "Nadya.md", into: NOTE } });
    expect(report.merged).toBe(NOTE);
    expect(report.removed).toEqual(["Nadya.md"]);
    expect(decodeText(phone.disk.get(NOTE)!)).toBe(
      "---\ntags:\n  - человек\nphone: \"123\"\n---\n# Nadya\n\n![[Pasted image 1.png]]\n\n---\n\nTyped into the placeholder.\n",
    );
  });
});

describe("undelete: the path itself is taken", () => {
  it("case B — an empty note at the same path is listed as emptied and restored in place", async () => {
    const { storage, phone } = await scenario();
    phone.edit(NOTE, ""); // a link with a full path recreated it empty, at the original path
    await phone.engine.sync();

    const u = new Undeleter(phone.host());
    const rows = rowsOf((await u.load()).events);
    const row = rows.find((f) => f.path === NOTE)!;
    expect(row.emptied).toBe(true);
    const report = await u.restore({ files: [{ path: NOTE }] });
    expect(report.outcomes[0].status).toBe("restored-in-place");
    expect(decodeText(phone.disk.get(NOTE)!)).toBe(ORIGINAL);
    expect([...phone.disk.keys()].filter((p) => p.includes("restored"))).toEqual([]);
    await phone.engine.sync();
    const { state } = await loadRemoteState(storage);
    expect((state.files[NOTE] as { size: number }).size).toBe(encodeText(ORIGINAL).byteLength);
  });

  it("a real note at the path → restored as a dated copy; a second restore is a no-op", async () => {
    const { phone } = await scenario();
    phone.edit(NOTE, "a new, different note\n");
    const u = new Undeleter(phone.host());
    await u.load();
    const r1 = await u.restore({ files: [{ path: NOTE }] });
    expect(r1.outcomes[0]).toEqual(
      expect.objectContaining({ status: "restored-as-copy", target: "people/contacts/Nadya (restored 2026-12-21).md" }),
    );
    expect(decodeText(phone.disk.get(NOTE)!)).toBe("a new, different note\n");

    const u2 = new Undeleter(phone.host());
    phone.disk.set(NOTE, encodeText(ORIGINAL)); // pretend the user put it back by hand
    const r2 = await u2.restore({ files: [{ path: NOTE }] });
    expect(r2.outcomes[0].status).toBe("already-restored");
  });
});

describe("undelete: exclusions", () => {
  it("never lists a file in a local-only folder", async () => {
    const { phone } = await scenario();
    const rows = rowsOf((await new Undeleter(phone.host()).load()).events);
    expect(rows.some((f) => f.path.startsWith("private/"))).toBe(false);
  });
});
