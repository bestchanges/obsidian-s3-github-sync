/**
 * Undelete: which files are deleted, how deletes group into events, and the pure helpers a restore
 * needs (Undelete Design.md §5, §7.1).
 *
 * Nothing here writes. The data was always there: a delete is a journal tombstone, the snapshot
 * keeps tombstones forever (with `rev`/`by`/`at`), and the protocol never calls DeleteObject on
 * `files/`, so the object's latest S3 version is the last content the file had (§2.8, §2.9).
 *
 * Pure, so the plugin, tests and later the MCP server compute the same list.
 */

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { Snapshot, SnapshotEntry, Tombstone, isTombstone } from "./schemas";
import { canonicalKey } from "./casing";
import { splitFrontmatter } from "./frontmatter";
import type { StoredVersion } from "./history";

/** Deletes by one device this close together are one event (review decision §13.3). */
export const UNDELETE_EVENT_GAP_MS = 60_000;

export interface DeletedFile {
  /** the key as stored */
  path: string;
  /** revision of the tombstone */
  rev: number;
  /** delete time; absent on legacy tombstones (§2.2) */
  at?: string;
  /** legacy tombstones only: the delete happened before this time (the next newer entry's `at`) */
  before?: string;
  /** device id, or "git-sync" when the file was deleted in the GitHub repo */
  by: string;
}

export interface DeleteEvent<F extends DeletedFile = DeletedFile> {
  /** stable id for UI keys: the newest rev in the event */
  id: string;
  by: string;
  /** newest delete time in the event (or the legacy upper bound) */
  at?: string;
  before?: string;
  /** highest rev in the event — events sort by it */
  rev: number;
  /** files, sorted by path */
  files: F[];
}

/**
 * Tombstones in a folded state that are real deletes, newest first (§5):
 *  1. the folded entry is a tombstone;
 *  2. it has no `renamedTo` (that is a rename, the file lives on under the new name);
 *  3. no LIVE entry shares its canonical key (a case-only rename leaves the old casing behind);
 *  4. `isExcluded` (the device's exclusion rules) does not reject it.
 */
export function listDeletedFiles(
  state: Snapshot,
  isExcluded: (path: string) => boolean = () => false,
): DeletedFile[] {
  const entries = Object.entries(state.files) as [string, SnapshotEntry][];
  const live = new Set<string>();
  for (const [p, e] of entries) if (!isTombstone(e)) live.add(canonicalKey(p));

  // For legacy tombstones (no `at`): the smallest `at` among entries with a higher rev is an upper
  // bound on when the delete happened. Sorted ascending by rev, scanned from the top down.
  const timed = entries
    .filter(([, e]) => typeof e.at === "string")
    .map(([, e]) => ({ rev: e.rev, at: e.at as string }))
    .sort((a, b) => a.rev - b.rev);
  const boundAfter = (rev: number): string | undefined => {
    // binary search for the first timed entry with rev > `rev`
    let lo = 0;
    let hi = timed.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (timed[mid].rev <= rev) lo = mid + 1;
      else hi = mid;
    }
    return timed[lo]?.at;
  };

  const out: DeletedFile[] = [];
  for (const [path, e] of entries) {
    if (!isTombstone(e)) continue;
    if ((e as unknown as Tombstone).renamedTo) continue;
    if (live.has(canonicalKey(path))) continue;
    if (isExcluded(path)) continue;
    const row: DeletedFile = { path, rev: e.rev, by: e.by };
    if (e.at) row.at = e.at;
    else {
      const before = boundAfter(e.rev);
      if (before) row.before = before;
    }
    out.push(row);
  }
  return out.sort((a, b) => b.rev - a.rev || (a.path < b.path ? -1 : 1));
}

/** The time a row is shown and filtered by: its `at`, else its legacy upper bound. */
export function deletedTime(f: { at?: string; before?: string }): number | undefined {
  const s = f.at ?? f.before;
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
}

/**
 * Group deletes into events (§5 "Delete events"): every tombstone of one rev is one push of one
 * device, so one event; then neighbouring events of the SAME device whose times are within `gapMs`
 * of each other are joined, because the push debounce can split one user action into two pushes.
 */
export function groupDeleteEvents<F extends DeletedFile>(
  files: F[],
  gapMs: number = UNDELETE_EVENT_GAP_MS,
): DeleteEvent<F>[] {
  const byRev = new Map<number, F[]>();
  for (const f of files) {
    const list = byRev.get(f.rev);
    if (list) list.push(f);
    else byRev.set(f.rev, [f]);
  }
  const revs = [...byRev.keys()].sort((a, b) => b - a);

  const events: DeleteEvent<F>[] = [];
  let current: (DeleteEvent<F> & { oldest?: number }) | null = null;
  for (const rev of revs) {
    const group = byRev.get(rev)!;
    const by = group[0].by;
    const t = deletedTime(group[0]);
    const joinable =
      current !== null &&
      current.by === by &&
      t !== undefined &&
      current.oldest !== undefined &&
      current.oldest - t <= gapMs &&
      current.oldest - t >= 0;
    if (joinable && current) {
      current.files.push(...group);
      current.oldest = t;
      continue;
    }
    if (current) events.push(finish(current));
    current = {
      id: `rev-${rev}`,
      by,
      rev,
      files: [...group],
      oldest: t,
      ...(group[0].at ? { at: group[0].at } : {}),
      ...(group[0].before ? { before: group[0].before } : {}),
    };
  }
  if (current) events.push(finish(current));
  return events;
}

function finish<F extends DeletedFile>(e: DeleteEvent<F> & { oldest?: number }): DeleteEvent<F> {
  const { oldest: _oldest, ...rest } = e;
  rest.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return rest;
}

/** The version a restore of a deleted file takes by default: the latest stored version, which is
 * the last content before the delete because a tombstone writes no object (§5). For an "emptied"
 * file (a 0-byte placeholder took the same path, §7.1 case B) that is the newest NON-empty one. */
export function defaultRestoreVersion(versions: StoredVersion[]): StoredVersion | undefined {
  const newestFirst = [...versions].sort((a, b) => b.at.getTime() - a.at.getTime());
  const latest = newestFirst.find((v) => v.isLatest) ?? newestFirst[0];
  if (latest && latest.size > 0) return latest;
  return newestFirst.find((v) => v.size > 0) ?? latest;
}

/** An "emptied" trail: the current version is empty and an older version is not (§5, §7.1 B).
 * Returns the version that would be restored, or undefined. */
export function emptiedRestoreVersion(versions: StoredVersion[]): StoredVersion | undefined {
  const latest = versions.find((v) => v.isLatest);
  if (!latest || latest.size !== 0) return undefined;
  const older = [...versions]
    .filter((v) => v.size > 0)
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  return older[0];
}

/** Empty, or nothing but whitespace — how Obsidian creates a note from an unresolved link. Only the
 * first 4 KB are looked at: anything bigger is not a placeholder. */
export function isBlankContent(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return true;
  if (bytes.byteLength > 4096) return false;
  for (const b of bytes) {
    // space, tab, LF, CR, and the UTF-8 BOM bytes
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0xef && b !== 0xbb && b !== 0xbf) {
      return false;
    }
  }
  return true;
}

/** `a/b/Note.md` → `Note.md` */
export function basenameOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** Where a restore goes when its path is taken by a non-empty file (§7.2, decision §13.4):
 * `<dir>/<name> (restored YYYY-MM-DD).<ext>`, in local time. */
export function restoredName(path: string, now: Date): string {
  const dir = dirOf(path);
  const base = basenameOf(path);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const name = `${stem} (restored ${date})${ext}`;
  return dir ? `${dir}/${name}` : name;
}

export interface PlaceholderCandidate {
  path: string;
  /** creation time, ms since epoch */
  createdMs: number;
  blank: boolean;
}

export interface Placeholder extends PlaceholderCandidate {
  /** the placeholder holds the deleted file's own path (case B) */
  samePath: boolean;
}

/**
 * Files that took a deleted file's name after it was deleted (§7.1): same file name (case- and
 * NFC-insensitive) and created strictly after the delete. A file of that name created BEFORE the
 * delete is a different note and is never offered (decision §13.8: name + time is enough).
 * Without a known delete time nothing qualifies — guessing would risk deleting a real note.
 */
export function findPlaceholders(
  deleted: { path: string; at?: string },
  candidates: PlaceholderCandidate[],
): Placeholder[] {
  if (!deleted.at) return [];
  const deletedMs = Date.parse(deleted.at);
  if (Number.isNaN(deletedMs)) return [];
  const name = canonicalKey(basenameOf(deleted.path));
  const self = canonicalKey(deleted.path);
  return candidates
    .filter((c) => canonicalKey(basenameOf(c.path)) === name && c.createdMs > deletedMs)
    .map((c) => ({ ...c, samePath: canonicalKey(c.path) === self }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * "Move this text into the restored note" (§7.1 case C ①): the placeholder's body goes at the end
 * of the original under a `---` rule; its frontmatter keys the original lacks are added, and where
 * both set a key the ORIGINAL's value stays. The original's frontmatter is kept verbatim unless a
 * key is actually added.
 */
export function mergePlaceholderText(original: string, placeholder: string): string {
  const o = splitFrontmatter(original);
  const p = splitFrontmatter(placeholder);

  let head = original.slice(0, original.length - o.body.length); // the fenced block, verbatim
  const pObj = p.frontmatter === null ? null : parseMapping(p.frontmatter);
  if (pObj && Object.keys(pObj).length > 0) {
    const oObj = o.frontmatter === null ? {} : parseMapping(o.frontmatter);
    if (oObj) {
      const added = Object.keys(pObj).filter((k) => !(k in oObj));
      if (added.length > 0) {
        const merged: Record<string, unknown> = { ...oObj };
        for (const k of added) merged[k] = pObj[k];
        head = `---\n${stringifyYaml(merged).replace(/\n$/, "")}\n---\n`;
      }
    }
  }

  // A placeholder whose frontmatter didn't parse keeps it as text, so nothing typed is lost.
  const extra = (pObj === null ? placeholder : p.body).trim();
  const body = o.body.replace(/\s+$/, "");
  if (!extra) return head + o.body;
  return `${head}${body}${body ? "\n\n" : ""}---\n\n${extra}\n`;
}

function parseMapping(yaml: string): Record<string, unknown> | null {
  try {
    const v = parseYaml(yaml);
    if (v === null || v === undefined) return {};
    return typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a link path the way Obsidian does, against a given set of paths (§5 "Linked deleted
 * files"): exact vault path, then relative to the linking note's folder, then by file name with the
 * shortest path winning. `.md` is implied when the link has no extension. Identity is canonical
 * (case/NFC-insensitive). Returns the matching path as stored, or null.
 */
export function resolveLinkPath(linkpath: string, sourcePath: string, paths: Iterable<string>): string | null {
  let link = linkpath.trim();
  try {
    link = decodeURI(link);
  } catch {
    /* keep as is */
  }
  link = link.replace(/^\/+/, "");
  if (!link) return null;
  const withMd = /\.[^/.]+$/.test(basenameOf(link)) ? [link] : [link, `${link}.md`];

  const byKey = new Map<string, string>();
  for (const p of paths) byKey.set(canonicalKey(p), p);

  // 1. exact vault path
  for (const l of withMd) {
    const hit = byKey.get(canonicalKey(l));
    if (hit) return hit;
  }
  // 2. relative to the source note's folder (handles ./ and ../)
  const dir = dirOf(sourcePath);
  for (const l of withMd) {
    const rel = normalizeRelative(dir ? `${dir}/${l}` : l);
    if (rel) {
      const hit = byKey.get(canonicalKey(rel));
      if (hit) return hit;
    }
  }
  // 3. by name (link may carry a partial path: match it as a path suffix), shortest path wins
  let best: string | null = null;
  for (const l of withMd) {
    const suffix = canonicalKey(l);
    for (const [key, p] of byKey) {
      if (key === suffix || key.endsWith(`/${suffix}`)) {
        if (!best || p.length < best.length) best = p;
      }
    }
    if (best) return best;
  }
  return null;
}

function normalizeRelative(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

/** Links and embeds in a note's text: `[[x]]`, `![[x|alias]]`, `[t](x)`, `![](x)`. External URLs
 * are skipped. Returns raw link paths with `#heading`/`^block`/`|alias` stripped, de-duplicated.
 * The plugin prefers Obsidian's metadata cache; this is the fallback for a note that is not in the
 * vault (a deleted one), and what the tests and the CLI use. */
export function extractLinkPaths(text: string): string[] {
  const out = new Set<string>();
  const wiki = /!?\[\[([^\]\n]+?)\]\]/g;
  for (const m of text.matchAll(wiki)) {
    const target = m[1].split("|")[0].split("#")[0].trim();
    if (target) out.add(target);
  }
  const md = /!?\[[^\]\n]*\]\(([^)\n]+)\)/g;
  for (const m of text.matchAll(md)) {
    let target = m[1].trim();
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
    target = target.split(/\s+"/)[0].split("#")[0].trim();
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http:, obsidian:, mailto: …
    out.add(target);
  }
  return [...out];
}
