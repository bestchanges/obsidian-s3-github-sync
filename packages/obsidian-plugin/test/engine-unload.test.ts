import { describe, expect, it } from "vitest";
import {
  decodeJsonGz,
  decodeText,
  encodeText,
  InMemoryStorage,
  loadRemoteState,
  parseDelta,
  type Delta,
  type FileEntry,
} from "@vault-sync/core";
import { SyncEngine, SyncState } from "../src/engine";

/**
 * Unload (Unload Design.md): per-device cloud-only folders. Two devices share one versioned
 * in-memory bucket — `full` (the laptop: the whole vault) and `phone` (unloads some folders) — so
 * each test asserts on what the FLEET ends up with, not on engine internals: what is on each disk,
 * what S3 holds, and above all that unloading never published a tombstone.
 */

/** Map-backed vault with real folder semantics (list/rmdir) and mtimes. */
function makeVault(disk: Map<string, Uint8Array>, dirs = new Set<string>()) {
  const mtimes = new Map<string, number>();
  const parentsOf = (p: string) => {
    const parts = p.split("/").slice(0, -1);
    return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  };
  for (const p of disk.keys()) for (const d of parentsOf(p)) dirs.add(d);
  const vault = {
    configDir: ".obsidian",
    getFiles: () =>
      [...disk.keys()]
        .filter((p) => !p.startsWith(".obsidian/"))
        .map((p) => ({ path: p, stat: { mtime: mtimes.get(p) ?? 1, size: disk.get(p)!.byteLength } })),
    adapter: {
      list: async (dir: string) => ({
        files: [...disk.keys()].filter((p) => p.slice(0, p.lastIndexOf("/")) === dir),
        folders: [...dirs].filter((d) => d.slice(0, Math.max(0, d.lastIndexOf("/"))) === dir && d !== dir),
      }),
      stat: async (p: string) =>
        disk.has(p) ? { type: "file", mtime: mtimes.get(p) ?? 1, size: disk.get(p)!.byteLength } : dirs.has(p) ? { type: "folder", mtime: 1, size: 0 } : null,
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
  return { vault, dirs, mtimes };
}

const enc = (s: string) => encodeText(s);
const txt = (b: Uint8Array | undefined) => (b ? decodeText(b) : undefined);

interface Device {
  engine: SyncEngine;
  disk: Map<string, Uint8Array>;
  dirs: Set<string>;
  state: SyncState;
  /** simulate the user creating/editing a file: write + vault event */
  edit(path: string, content: string | Uint8Array): void;
  remove(path: string): void;
  /** let time pass: sync's own writes are echo-suppressed for 500 ms (the `applying` set), which a
   * test acting instantly would otherwise run into — a real user can't edit within that window. */
  settle(): void;
}

function device(
  storage: InMemoryStorage,
  id: string,
  opts: {
    rules?: string[];
    files?: Record<string, string>;
    excluded?: string[];
    cap?: number;
    state?: SyncState;
    onState?: (s: SyncState) => void;
  } = {},
): Device {
  const disk = new Map<string, Uint8Array>(Object.entries(opts.files ?? {}).map(([p, c]) => [p, enc(c)]));
  const { vault, dirs, mtimes } = makeVault(disk);
  const state: SyncState = opts.state ?? { lastSyncedRev: 0, files: {} };
  const engine = new SyncEngine(vault as any, storage, state, {
    deviceId: id,
    selfDir: ".obsidian/plugins/vault-s3-sync",
    excludedFolders: opts.excluded ?? [],
    unloadRules: opts.rules ?? [],
    concurrency: 4,
    maxDownloadBytes: opts.cap ?? 0,
    verbose: false,
    log: () => {},
    onStateChanged: async (s) => opts.onState?.(s),
  });
  for (const p of disk.keys()) engine.markDirty(p);
  return {
    engine,
    disk,
    dirs,
    state,
    settle() {
      engine.applying.clear();
    },
    edit(path, content) {
      engine.applying.clear();
      disk.set(path, typeof content === "string" ? enc(content) : content);
      const parts = path.split("/").slice(0, -1);
      parts.forEach((_, i) => dirs.add(parts.slice(0, i + 1).join("/")));
      mtimes.set(path, Date.now());
      engine.markDirty(path);
    },
    remove(path) {
      engine.applying.clear();
      disk.delete(path);
      engine.markDirty(path);
    },
  };
}

async function deltas(storage: InMemoryStorage): Promise<Delta[]> {
  const keys = (await storage.list("deltas/")).map((o) => o.key).sort();
  const out: Delta[] = [];
  for (const k of keys) out.push(parseDelta(decodeJsonGz((await storage.get(k))!.body)));
  return out;
}
const tombstonesIn = async (storage: InMemoryStorage) =>
  (await deltas(storage)).flatMap((d) => Object.entries(d.files).filter(([, e]) => "deleted" in e).map(([p]) => p));
async function remoteText(storage: InMemoryStorage, path: string): Promise<string | undefined> {
  const { state } = await loadRemoteState(storage);
  const e = state.files[path];
  if (!e || "deleted" in e) return undefined;
  return txt((await storage.get(`files/${path}`))!.body);
}

/** Seed the bucket from a laptop that holds the whole vault. */
async function fleet(files: Record<string, string>) {
  const storage = new InMemoryStorage();
  const full = device(storage, "laptop", { files });
  await full.engine.sync();
  return { storage, full };
}

const VAULT = {
  "notes/today.md": "today\n",
  "archive/2019/old.md": "old\n",
  "archive/2019/older.md": "older\n",
  "archive/keep/k.md": "keep\n",
};

describe("unload: a fresh device with rules never downloads unloaded folders", () => {
  it("downloads only loaded folders; the rest lands in the cloud-only index", async () => {
    const { storage } = await fleet(VAULT);
    const phone = device(storage, "phone", { rules: ["archive", "!archive/keep"] });
    await phone.engine.sync();

    expect([...phone.disk.keys()].sort()).toEqual(["archive/keep/k.md", "notes/today.md"]);
    expect(Object.keys(phone.engine.cloudOnlyFiles()).sort()).toEqual(["archive/2019/old.md", "archive/2019/older.md"]);
    expect(Object.keys(phone.state.files)).not.toContain("archive/2019/old.md");
  });
});

describe("unload: evicting a folder that is already on the device", () => {
  it("removes published files locally and publishes ZERO tombstones", async () => {
    const { storage, full } = await fleet(VAULT);
    const phone = device(storage, "phone");
    await phone.engine.sync();
    expect(phone.disk.size).toBe(4);

    phone.settle();
    phone.engine.setUnloadRules(["archive"]);
    const r = await phone.engine.evictUnloadedFiles();

    expect(r.evicted).toBe(3);
    expect(r.kept).toEqual([]);
    expect([...phone.disk.keys()]).toEqual(["notes/today.md"]);
    expect(await tombstonesIn(storage)).toEqual([]);
    // the laptop still has everything after another round
    await full.engine.sync();
    expect(full.disk.size).toBe(4);
    // empty subfolders go, the top unloaded folder stays (badge + right-click to load back)
    expect(phone.dirs.has("archive")).toBe(true);
    expect(phone.dirs.has("archive/2019")).toBe(false);
  });

  it("keeps a file whose local edit isn't in S3 yet — and publishes it in the same cycle", async () => {
    const { storage } = await fleet(VAULT);
    const phone = device(storage, "phone");
    await phone.engine.sync();
    phone.edit("archive/2019/old.md", "old\nedited on the phone\n");

    phone.settle();
    phone.engine.setUnloadRules(["archive"]);
    const r = await phone.engine.evictUnloadedFiles();

    // push runs before evict, so the edit is published and then evicted like the rest
    expect(await remoteText(storage, "archive/2019/old.md")).toBe("old\nedited on the phone\n");
    expect(r.evicted).toBe(3);
    expect(await tombstonesIn(storage)).toEqual([]);
  });

  it("a late delete event for an evicted file is a no-op, never a tombstone", async () => {
    const { storage } = await fleet(VAULT);
    const phone = device(storage, "phone");
    await phone.engine.sync();
    phone.settle();
    phone.engine.setUnloadRules(["archive"]);
    await phone.engine.evictUnloadedFiles();

    phone.engine.markDirty("archive/2019/old.md"); // the vault's delete event, arriving late
    await phone.engine.sync();
    expect(await tombstonesIn(storage)).toEqual([]);
  });
});

describe("unload: steady state", () => {
  it("remote edits to cloud-only files are not downloaded but update the index; deletes drop out", async () => {
    const { storage, full } = await fleet(VAULT);
    const phone = device(storage, "phone", { rules: ["archive"] });
    await phone.engine.sync();

    full.edit("archive/2019/old.md", "old v2\n");
    full.remove("archive/2019/older.md");
    await full.engine.sync();
    await phone.engine.sync();

    expect(phone.disk.has("archive/2019/old.md")).toBe(false);
    const idx = phone.engine.cloudOnlyFiles();
    expect(Object.keys(idx).sort()).toEqual(["archive/2019/old.md", "archive/keep/k.md"]);
    expect((idx["archive/2019/old.md"] as FileEntry).size).toBe(enc("old v2\n").byteLength);
  });

  it("a note created in an unloaded folder is uploaded, and stays fully synced while resident", async () => {
    const { storage, full } = await fleet(VAULT);
    const phone = device(storage, "phone", { rules: ["archive"] });
    await phone.engine.sync();

    phone.edit("archive/new idea.md", "from the phone\n");
    await phone.engine.sync();
    await full.engine.sync();
    expect(txt(full.disk.get("archive/new idea.md"))).toBe("from the phone\n");

    // the laptop edits it: the RESIDENT copy on the phone must follow, or its next edit would be
    // pushed over this one unmerged (push doesn't merge)
    full.edit("archive/new idea.md", "from the phone\nand the laptop\n");
    await full.engine.sync();
    await phone.engine.sync();
    expect(txt(phone.disk.get("archive/new idea.md"))).toBe("from the phone\nand the laptop\n");
  });
});

describe("unload: same-path collisions never overwrite the cloud copy", () => {
  it("text: a new local note at a cloud-only path union-merges with it", async () => {
    const { storage, full } = await fleet({ "diary/2026-12-20.md": "written on the laptop\n" });
    const phone = device(storage, "phone", { rules: ["diary"] });
    await phone.engine.sync();
    expect(phone.disk.has("diary/2026-12-20.md")).toBe(false);

    // e.g. the daily-note plugin creating "today" inside the unloaded diary folder
    phone.edit("diary/2026-12-20.md", "written on the phone\n");
    await phone.engine.sync();

    const remote = await remoteText(storage, "diary/2026-12-20.md");
    expect(remote).toContain("written on the laptop");
    expect(remote).toContain("written on the phone");
    await full.engine.sync();
    expect(txt(full.disk.get("diary/2026-12-20.md"))).toContain("written on the laptop");
  });

  it("text: a case-variant path is the same node and merges too", async () => {
    const { storage } = await fleet({ "Diary/Note.md": "laptop\n" });
    const phone = device(storage, "phone", { rules: ["diary"] });
    await phone.engine.sync();
    phone.edit("diary/note.md", "phone\n");
    await phone.engine.sync();
    const { state } = await loadRemoteState(storage);
    const live = Object.entries(state.files).filter(([, e]) => !("deleted" in e)).map(([p]) => p);
    expect(live).toHaveLength(1);
    const body = txt((await storage.get(`files/${live[0]}`))!.body)!;
    expect(body).toContain("laptop");
    expect(body).toContain("phone");
  });

  it("binary: both copies are kept — the local one as a conflict copy", async () => {
    const storage = new InMemoryStorage();
    const full = device(storage, "laptop");
    full.edit("media/pic.png", new Uint8Array([1, 2, 3]));
    await full.engine.sync();
    const phone = device(storage, "phone", { rules: ["media"] });
    await phone.engine.sync();

    phone.edit("media/pic.png", new Uint8Array([9, 9]));
    await phone.engine.sync();

    const { state } = await loadRemoteState(storage);
    expect([...(await storage.get("files/media/pic.png"))!.body]).toEqual([1, 2, 3]);
    const copy = Object.keys(state.files).find((p) => p.includes("conflict phone"));
    expect(copy).toBe("media/pic (conflict phone).png");
    expect([...(await storage.get(`files/${copy}`))!.body]).toEqual([9, 9]);
    expect([...phone.disk.get("media/pic.png")!]).toEqual([1, 2, 3]);
  });
});

describe("load: bringing a folder back", () => {
  it("downloads every cloud-only file of the folder, though they are older than the cursor", async () => {
    const { storage } = await fleet(VAULT);
    const phone = device(storage, "phone", { rules: ["archive"] });
    await phone.engine.sync();
    expect(phone.disk.size).toBe(1);

    phone.engine.setUnloadRules([]);
    await phone.engine.sync();
    expect(phone.disk.size).toBe(1); // an ordinary pull never brings them back — hence fetchMissing
    const r = await phone.engine.fetchMissingFiles();
    expect(r.downloaded).toBe(3);
    expect(phone.disk.size).toBe(4);
    expect(Object.keys(phone.engine.cloudOnlyFiles())).toEqual([]);
  });
});

describe("size cap: cloud-only too, and resident files are never left stale", () => {
  it("an untracked over-cap file is skipped into the index", async () => {
    const big = "x".repeat(2048);
    const { storage } = await fleet({ "a/big.md": big, "a/small.md": "s\n" });
    const phone = device(storage, "phone", { cap: 1024 });
    await phone.engine.sync();
    expect(phone.disk.has("a/big.md")).toBe(false);
    expect(Object.keys(phone.engine.cloudOnlyFiles())).toEqual(["a/big.md"]);
  });

  it("a resident file that grows past the cap still follows remote edits", async () => {
    const { storage, full } = await fleet({ "a/grows.md": "small\n" });
    const phone = device(storage, "phone", { cap: 1024 });
    await phone.engine.sync();
    const big = "small\n" + "y".repeat(2048);
    full.edit("a/grows.md", big);
    await full.engine.sync();
    await phone.engine.sync();
    expect(txt(phone.disk.get("a/grows.md"))).toBe(big);
  });
});

describe("excluded folders: re-enabling fetches what the cursor already passed (§12)", () => {
  it("downloads the folder's cloud files and publishes local ones created while excluded", async () => {
    const { storage, full } = await fleet({ "priv/remote.md": "from laptop\n" });
    const phone = device(storage, "phone", { excluded: ["priv"], files: { "priv/local.md": "phone only\n" } });
    await phone.engine.sync();
    expect(phone.disk.has("priv/remote.md")).toBe(false);

    // the plugin rebuilds the engine with the new settings, handing over the same state
    const disk = phone.disk;
    const reenabled = device(storage, "phone", { state: phone.state });
    for (const [p, b] of disk) reenabled.disk.set(p, b);
    await reenabled.engine.sync();
    expect(reenabled.disk.has("priv/remote.md")).toBe(false); // the bug: nothing brings it back

    await reenabled.engine.fetchMissingFiles(["priv"]);
    expect(txt(reenabled.disk.get("priv/remote.md"))).toBe("from laptop\n");
    await full.engine.sync();
    expect(txt(full.disk.get("priv/local.md"))).toBe("phone only\n");
  });
});

describe("cursor: a pull whose every entry is filtered out still advances", () => {
  it("doesn't re-list the same deltas forever on a device that keeps none of them", async () => {
    const { storage, full } = await fleet({ "archive/a.md": "a\n" });
    const phone = device(storage, "phone", { rules: ["archive"] });
    await phone.engine.sync();
    full.edit("archive/a.md", "a2\n");
    await full.engine.sync();
    const head = full.state.lastSyncedRev;
    await phone.engine.sync();
    expect(phone.state.lastSyncedRev).toBe(head);
  });
});

describe("unload: crash safety of the eviction order", () => {
  it("persists state WITHOUT the evicted files before deleting any of them", async () => {
    const { storage } = await fleet(VAULT);
    let persisted: string[] = [];
    const phone = device(storage, "phone", { onState: (st) => void (persisted = Object.keys(st.files)) });
    await phone.engine.sync();
    phone.settle();
    const removeSeen: string[][] = [];
    const vault = (phone.engine as any).vault;
    const realRemove = vault.adapter.remove;
    vault.adapter.remove = async (p: string) => {
      removeSeen.push([p, ...persisted]);
      return realRemove(p);
    };
    phone.engine.setUnloadRules(["archive"]);
    await phone.engine.evictUnloadedFiles();
    expect(removeSeen).toHaveLength(3);
    for (const [path, ...stateAtDelete] of removeSeen) expect(stateAtDelete).not.toContain(path);
  });

  it("an untracked local file identical to its cloud-only entry is adopted — no upload, no tombstone", async () => {
    const { storage } = await fleet(VAULT);
    const phone = device(storage, "phone", { rules: ["archive"] });
    await phone.engine.sync();
    const before = (await deltas(storage)).length;
    // what a crash between "persist" and "delete" leaves behind
    phone.edit("archive/2019/old.md", "old\n");
    await phone.engine.sync();
    expect((await deltas(storage)).length).toBe(before);
    expect(Object.keys(phone.state.files)).toContain("archive/2019/old.md");
    expect(Object.keys(phone.engine.cloudOnlyFiles())).not.toContain("archive/2019/old.md");
  });
});
