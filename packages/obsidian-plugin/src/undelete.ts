import {
  DeleteEvent,
  DeletedFile,
  Placeholder,
  PlaceholderCandidate,
  Snapshot,
  StorageAdapter,
  StoredVersion,
  basenameOf,
  canonicalKey,
  contentHash,
  defaultRestoreVersion,
  emptiedRestoreVersion,
  extractLinkPaths,
  fileKey,
  findPlaceholders,
  groupDeleteEvents,
  isBlankContent,
  isTombstone,
  listDeletedFiles,
  loadRemoteState,
  mapPool,
  mergePlaceholderText,
  readStoredVersionContent,
  readStoredVersions,
  resolveLinkPath,
  restoredName,
} from "@vault-sync/core";

/**
 * Undelete — the restore logic behind the Deleted files modal and the CLI (Undelete Design.md).
 *
 * No Obsidian imports: everything that touches the vault goes through `UndeleteHost`, so the logic
 * is tested against a fake vault and the real one lives in main.ts.
 *
 * A restore is an ordinary local write. The vault event marks it dirty and the normal push debounce
 * publishes it as a new revision (decision §13.1: no forced cycle). Files restored together are
 * written back to back, so one push usually carries all of them.
 */

export interface LocalFileInfo {
  path: string;
  /** creation time, ms */
  ctime: number;
  size: number;
}

export interface UndeleteHost {
  storage: StorageAdapter;
  isExcluded(path: string): boolean;
  /** every file in the vault index on this device */
  listLocal(): LocalFileInfo[];
  readLocal(path: string): Promise<Uint8Array | null>;
  /** create a new file, creating missing parent folders */
  create(path: string, bytes: Uint8Array): Promise<void>;
  /** replace an existing file's bytes */
  overwrite(path: string, bytes: Uint8Array): Promise<void>;
  /** delete a file the way the user's "Deleted files" setting says (trash or permanent) */
  trash(path: string): Promise<void>;
  /** tabs showing `from` switch to `to` (best-effort) */
  retarget(from: string, to: string): Promise<void>;
  markDirty(path: string): void;
  log(level: "info" | "warn" | "error", msg: string): void;
  now?(): Date;
}

/** One row of the list: a deleted file, or an "emptied" one — a 0-byte placeholder took its path
 * after the delete, so the snapshot no longer has the tombstone (§5, §7.1 case B). */
export interface UndeleteRow extends DeletedFile {
  emptied?: boolean;
}

export interface UndeleteListing {
  events: DeleteEvent<UndeleteRow>[];
  /** every live path in the cloud state — for link resolution */
  livePaths: string[];
}

export interface VersionList {
  versions: StoredVersion[];
  /** false when the S3 user can't list versions (missing s3:ListBucketVersions) — only the current
   * version is available then */
  canList: boolean;
  /** the version a restore takes unless the user picks another */
  restore?: StoredVersion;
}

export interface PlaceholderInfo extends Placeholder {
  /** present on this device (a placeholder only in the cloud can't be removed from here) */
  local: boolean;
  /** text of a non-empty placeholder, for preview and merge */
  text?: string;
}

export interface RestoreFile {
  path: string;
  /** omitted → the default restore version */
  version?: StoredVersion;
}

export interface RestoreRequest {
  files: RestoreFile[];
  /** placeholders to delete; each names the restored path it stood in for */
  removePlaceholders?: { path: string; replacedBy: string }[];
  /** move a non-empty placeholder's text into the restored note, then remove the placeholder */
  mergePlaceholder?: { placeholder: string; into: string };
}

export type RestoreStatus =
  | "restored"
  | "restored-in-place"
  | "restored-as-copy"
  | "already-restored"
  | "missing"
  | "failed";

export interface RestoreOutcome {
  path: string;
  /** where the bytes went (differs from `path` for a copy) */
  target: string;
  status: RestoreStatus;
  error?: string;
}

export interface RestoreReport {
  outcomes: RestoreOutcome[];
  removed: string[];
  merged?: string;
  /** placeholders that couldn't be removed, with the reason */
  skipped: { path: string; reason: string }[];
}

const OK: RestoreStatus[] = ["restored", "restored-in-place", "restored-as-copy", "already-restored"];

export class Undeleter {
  private state: Snapshot | null = null;
  private versionCache = new Map<string, VersionList>();

  constructor(private host: UndeleteHost) {}

  /** Read the cloud state (snapshot ⊕ newer deltas, §8) and build the list. Cached until `force`. */
  async load(force = false): Promise<UndeleteListing> {
    if (!this.state || force) {
      this.state = (await loadRemoteState(this.host.storage)).state;
      this.versionCache.clear();
    }
    const state = this.state;
    const rows: UndeleteRow[] = listDeletedFiles(state, (p) => this.host.isExcluded(p));

    // "Emptied": live 0-byte files whose older versions have content (§5). A vault has few empty
    // files, so this is a handful of ListObjectVersions, and only while the modal is open.
    const empties = Object.entries(state.files).filter(
      ([p, e]) => !isTombstone(e) && (e as { size?: number }).size === 0 && !this.host.isExcluded(p),
    );
    const emptied = await mapPool(empties, 4, async ([path, e]) => {
      try {
        const list = await this.versions(path);
        if (!list.canList || !emptiedRestoreVersion(list.versions)) return null;
        const latest = list.versions.find((v) => v.isLatest);
        const row: UndeleteRow = { path, rev: e.rev, by: e.by, emptied: true };
        const at = e.at ?? latest?.at.toISOString();
        if (at) row.at = at;
        return row;
      } catch {
        return null;
      }
    });
    for (const r of emptied) if (r) rows.push(r);

    const livePaths = Object.entries(state.files)
      .filter(([, e]) => !isTombstone(e))
      .map(([p]) => p);
    return { events: groupDeleteEvents(rows), livePaths };
  }

  /** Stored versions of a path, newest first, and the one a restore would take. */
  async versions(path: string): Promise<VersionList> {
    const cached = this.versionCache.get(path);
    if (cached) return cached;
    let list: VersionList;
    try {
      const versions = await readStoredVersions(this.host.storage, path);
      list = { versions, canList: true, restore: defaultRestoreVersion(versions) };
    } catch (err) {
      // No s3:ListBucketVersions (or no listVersions on the adapter): the current object is still
      // the last content before the delete, so restore works — only older versions are out of reach.
      this.host.log("warn", `undelete: can't list versions of ${path}: ${String(err)}`);
      const obj = await this.host.storage.get(fileKey(path));
      const versions: StoredVersion[] = obj
        ? [{
            versionId: obj.versionId ?? "",
            at: new Date(Number.NaN),
            size: obj.body.byteLength,
            hash: contentHash(obj.body),
            isLatest: true,
          }]
        : [];
      list = { versions, canList: false, restore: versions[0] };
    }
    this.versionCache.set(path, list);
    return list;
  }

  /** Bytes of a stored version, checked against its hash when the ETag is a plain MD5 (multipart
   * and SSE-KMS ETags are not, and can't be checked). */
  async content(path: string, version: StoredVersion): Promise<Uint8Array | null> {
    const body = version.versionId
      ? await readStoredVersionContent(this.host.storage, path, version.versionId)
      : (await this.host.storage.get(fileKey(path)))?.body ?? null;
    if (!body) return null;
    if (/^md5:[0-9a-f]{32}$/.test(version.hash) && contentHash(body) !== version.hash) {
      throw new Error(`content of ${path} doesn't match its stored hash`);
    }
    return body;
  }

  /** Deleted files the given note text links to or embeds (§5 "Linked deleted files"). A link that
   * resolves to a live file — in the cloud or on this device — is left alone. */
  linkedDeleted(notePath: string, text: string, listing: UndeleteListing): UndeleteRow[] {
    const deleted = new Map<string, UndeleteRow>();
    for (const ev of listing.events) for (const f of ev.files) if (!f.emptied) deleted.set(f.path, f);
    const live = new Set<string>(listing.livePaths);
    for (const f of this.host.listLocal()) live.add(f.path);
    const all = [...live, ...deleted.keys()];
    const out = new Map<string, UndeleteRow>();
    for (const link of extractLinkPaths(text)) {
      const hit = resolveLinkPath(link, notePath, all);
      if (!hit || canonicalKey(hit) === canonicalKey(notePath)) continue;
      const row = deleted.get(hit);
      if (row && !live.has(hit)) out.set(hit, row);
    }
    return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** Files that took the deleted file's name after the delete (§7.1), on this device and in the
   * cloud. A placeholder only in the cloud gets its creation time from its oldest S3 version. */
  async placeholders(row: UndeleteRow): Promise<PlaceholderInfo[]> {
    const name = canonicalKey(basenameOf(row.path));
    const sameName = (p: string) => canonicalKey(basenameOf(p)) === name;
    const local = this.host.listLocal().filter((f) => sameName(f.path));
    const localKeys = new Set(local.map((f) => canonicalKey(f.path)));

    const candidates: (PlaceholderCandidate & { local: boolean; text?: string })[] = [];
    for (const f of local) {
      const bytes = await this.host.readLocal(f.path);
      if (!bytes) continue;
      const blank = isBlankContent(bytes);
      candidates.push({
        path: f.path,
        createdMs: f.ctime,
        blank,
        local: true,
        ...(blank ? {} : { text: decode(bytes) }),
      });
    }
    const state = this.state;
    if (state) {
      for (const [p, e] of Object.entries(state.files)) {
        if (isTombstone(e) || !sameName(p) || localKeys.has(canonicalKey(p))) continue;
        try {
          const { versions } = await this.versions(p);
          const oldest = versions[versions.length - 1];
          if (!oldest || Number.isNaN(oldest.at.getTime())) continue;
          candidates.push({
            path: p,
            createdMs: oldest.at.getTime(),
            blank: (e as { size?: number }).size === 0,
            local: false,
          });
        } catch {
          /* can't tell when it was created → not offered */
        }
      }
    }
    const byPath = new Map(candidates.map((c) => [c.path, c]));
    return findPlaceholders(row, candidates).map((p) => {
      const c = byPath.get(p.path)!;
      return { ...p, local: c.local, ...(c.text !== undefined ? { text: c.text } : {}) };
    });
  }

  /**
   * Restore files (§7): write each chosen version back at its original path, then merge and remove
   * placeholders. Order is what makes a failure safe — originals first, so a failure can leave an
   * extra placeholder but never loses the original.
   */
  async restore(req: RestoreRequest): Promise<RestoreReport> {
    const now = this.host.now?.() ?? new Date();
    const outcomes: RestoreOutcome[] = [];
    const targets = new Map<string, string>(); // original path → where it went
    const merge = req.mergePlaceholder;

    for (const f of req.files) {
      try {
        const version = f.version ?? (await this.versions(f.path)).restore;
        if (!version) {
          outcomes.push({ path: f.path, target: f.path, status: "missing" });
          continue;
        }
        const bytes = await this.content(f.path, version);
        if (!bytes) {
          outcomes.push({ path: f.path, target: f.path, status: "missing" });
          continue;
        }
        const outcome = await this.writeOne(f.path, bytes, now, merge);
        outcomes.push(outcome);
        if (OK.includes(outcome.status)) targets.set(f.path, outcome.target);
      } catch (err) {
        this.host.log("error", `undelete of ${f.path} failed: ${String(err)}`);
        outcomes.push({ path: f.path, target: f.path, status: "failed", error: String(err) });
      }
    }

    const report: RestoreReport = { outcomes, removed: [], skipped: [] };
    const removals = [...(req.removePlaceholders ?? [])];

    // C ①: move the placeholder's text into the restored note. A same-path placeholder was already
    // merged in place by writeOne (there is nothing to remove then).
    if (merge && targets.has(merge.into) && canonicalKey(merge.placeholder) !== canonicalKey(merge.into)) {
      try {
        const target = targets.get(merge.into)!;
        const original = await this.host.readLocal(target);
        const extra = await this.host.readLocal(merge.placeholder);
        if (original && extra) {
          const merged = mergePlaceholderText(decode(original), decode(extra));
          await this.host.overwrite(target, new TextEncoder().encode(merged));
          this.host.markDirty(target);
          report.merged = target;
          removals.push({ path: merge.placeholder, replacedBy: merge.into });
        }
      } catch (err) {
        this.host.log("error", `undelete: merging ${merge.placeholder} failed: ${String(err)}`);
        report.skipped.push({ path: merge.placeholder, reason: `merge failed: ${String(err)}` });
      }
    } else if (merge && canonicalKey(merge.placeholder) === canonicalKey(merge.into) && targets.has(merge.into)) {
      report.merged = targets.get(merge.into);
    }

    const localKeys = new Map(this.host.listLocal().map((f) => [canonicalKey(f.path), f.path]));
    const restoredKeys = new Set([...targets.values()].map(canonicalKey));
    for (const r of removals) {
      const target = targets.get(r.replacedBy);
      if (!target) {
        report.skipped.push({ path: r.path, reason: "its original was not restored" });
        continue;
      }
      const localPath = localKeys.get(canonicalKey(r.path));
      if (!localPath) {
        report.skipped.push({ path: r.path, reason: "not on this device — remove it where it is" });
        continue;
      }
      if (restoredKeys.has(canonicalKey(localPath))) continue; // it IS the restored file (case B)
      try {
        await this.host.retarget(localPath, target);
        await this.host.trash(localPath);
        this.host.markDirty(localPath);
        report.removed.push(localPath);
      } catch (err) {
        report.skipped.push({ path: r.path, reason: String(err) });
      }
    }

    this.host.log(
      "info",
      `undelete: ${outcomes.map((o) => `${o.path} → ${o.status}${o.target !== o.path ? ` (${o.target})` : ""}`).join(", ")}` +
        (report.removed.length ? `; removed placeholder(s) ${report.removed.join(", ")}` : ""),
    );
    return report;
  }

  /** Write one file back, choosing the target per §7.2 / §7.1. */
  private async writeOne(
    path: string,
    bytes: Uint8Array,
    now: Date,
    merge: RestoreRequest["mergePlaceholder"],
  ): Promise<RestoreOutcome> {
    const existing = this.host.listLocal().find((f) => canonicalKey(f.path) === canonicalKey(path));
    if (!existing) {
      await this.host.create(path, bytes);
      this.host.markDirty(path);
      return { path, target: path, status: "restored" };
    }
    const local = (await this.host.readLocal(existing.path)) ?? new Uint8Array();
    if (bytesEqual(local, bytes)) return { path, target: existing.path, status: "already-restored" };
    if (isBlankContent(local)) {
      // §7.1 case B: an empty placeholder holds the path — write over it, nothing is lost.
      await this.host.overwrite(existing.path, bytes);
      this.host.markDirty(existing.path);
      return { path, target: existing.path, status: "restored-in-place" };
    }
    if (merge && canonicalKey(merge.into) === canonicalKey(path) && canonicalKey(merge.placeholder) === canonicalKey(path)) {
      // Case C ① at the same path: the original's text with the placeholder's appended, in place.
      const merged = mergePlaceholderText(decode(bytes), decode(local));
      await this.host.overwrite(existing.path, new TextEncoder().encode(merged));
      this.host.markDirty(existing.path);
      return { path, target: existing.path, status: "restored-in-place" };
    }
    // A real, different file holds the path: restore next to it (decision §13.4).
    const taken = new Set(this.host.listLocal().map((f) => canonicalKey(f.path)));
    let target = restoredName(path, now);
    for (let n = 2; taken.has(canonicalKey(target)); n++) {
      target = restoredName(path, now).replace(/\)(\.[^./]*)?$/, ` ${n})$1`);
    }
    await this.host.create(target, bytes);
    this.host.markDirty(target);
    return { path, target, status: "restored-as-copy" };
  }
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Short, human summary of a restore for a Notice or the CLI. */
export function describeReport(report: RestoreReport): string {
  const parts: string[] = [];
  for (const o of report.outcomes) {
    switch (o.status) {
      case "restored":
        parts.push(`restored ${o.path}`);
        break;
      case "restored-in-place":
        parts.push(`restored ${o.path} over the empty note there`);
        break;
      case "restored-as-copy":
        parts.push(`restored ${o.path} as ${o.target} (the name is taken by another note; links to the name still reach that note)`);
        break;
      case "already-restored":
        parts.push(`${o.path} is already restored`);
        break;
      case "missing":
        parts.push(`${o.path}: content no longer in the cloud`);
        break;
      case "failed":
        parts.push(`${o.path}: failed — ${o.error ?? "unknown error"}`);
        break;
    }
  }
  if (report.merged) parts.push(`moved the placeholder's text into ${report.merged}`);
  for (const p of report.removed) parts.push(`removed the placeholder ${p}`);
  for (const s of report.skipped) parts.push(`kept ${s.path} (${s.reason})`);
  return parts.join("; ");
}
