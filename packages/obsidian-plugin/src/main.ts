import { Menu, Notice, Platform, Plugin, PluginSettingTab, Setting, TAbstractFile, TFile, TFolder, getLinkpath, normalizePath, requestUrl } from "obsidian";
import { CycleAbandonedError, PendingWork, SyncEngine, SyncState, FileState, type CloudEntry } from "./engine";
import { setFolderUnloaded, parseUnloadRules, normalizeFolder } from "./unload";
import {
  CloudNoteModal,
  confirmDialog,
  folderIsUnloaded,
  folderStats,
  FolderPickModal,
  formatBytes,
  UnloadManageModal,
  type UnloadHost,
} from "./unload-ui";
import { canonicalKey } from "@vault-sync/core";
import { S3FetchAdapter } from "./s3-fetch-adapter";
import { SyncLogger } from "./logger";
import { VersionHistoryModal } from "./history-modal";
import { UndeleteModal } from "./undelete-modal";
import { Undeleter, describeReport, type UndeleteHost, type UndeleteRow } from "./undelete";
import { ForeignStateChoice, ForeignStateModal } from "./foreign-state-modal";
import { buildStarterZip, deliverFile, safeVaultName } from "./starter";
import { mobileModelFromUA } from "./device-id";
import { pollDelayMs, pushDelayMs, shouldSkipPoll } from "./poll-schedule";
import { ChangeNotifier, revTopic } from "./notify";
import {
  clientConfigs,
  probeMcp,
  readMcpConnection,
  TOKEN_PLACEHOLDER,
  type McpConnection,
} from "./mcp-info";
import { decodeJsonGz, deletedTime, encodeJsonGz, readStoredVersions } from "@vault-sync/core";

interface Settings {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
  deviceId: string;
  /** machine the deviceId/state were minted on — recomputed each load, never trusted from disk;
   * a mismatch means data.json was copied from another device (regenerate id + full resync) */
  machineFingerprint: string;
  pollIntervalSec: number; // default 15 — the BASELINE of the adaptive poll (§4.9a)
  excludedFolders: string[]; // local-only until re-enabled (§2.2)
  /** Cloud-only folders on THIS device (Unload Design.md): gitignore-style folder lines, see
   * unload.ts. Managed from the folder menu / "Cloud-only folders" dialog, not typed by hand. */
  unloadRules: string[];
  /** per-device download cap in MB; files larger than this stay in the cloud on THIS device to
   * save space (uploads always sync). 0 = no limit. Lives in per-device data.json, so each device
   * sets its own (e.g. 10 on mobile, 0 on the laptop). */
  maxDownloadMB: number;
  verbose: boolean; // Notice on every sync cycle that did something
  mobileConcurrency: number;
  desktopConcurrency: number;
  /** When true, all sync is held off — startup/poll/edit cycles no-op and manual sync/resync are
   * refused with a notice. Edits are still tracked (marked dirty) and flush once resumed. Use it to
   * finish configuring plugins on a new device before the first sync, or to pause temporarily. */
  syncPaused: boolean;
  /** Write a persistent, browsable log to disk and ship this device's recent tail to S3 (readable
   * from any device's settings). Off by default: no disk writes, no PUTs, and no note paths leave
   * the device until enabled. Toggle it on to investigate a sync issue. */
  loggingEnabled: boolean;
  /** Subscribe to change notifications over AWS IoT Core so peers' revisions arrive in
   * milliseconds instead of at the next poll (§4.14). Off by default — it needs `iotEndpoint` and
   * the matching IAM grants; with it off the plugin behaves exactly as before. */
  pushNotifications: boolean;
  /** IoT ATS data endpoint host for this account/region, e.g.
   * `a1b2c3d4e5f6g7.iot.eu-central-1.amazonaws.com` (`aws iot describe-endpoint
   * --endpoint-type iot:Data-ATS`). Only used when pushNotifications is on. */
  iotEndpoint: string;
  /** Bearer token for this vault's remote MCP server (§MCP.md). Per-device like the S3 keys —
   * data.json is excluded from sync by full path on both legs — and used only to build the
   * copy-ready client configs and the liveness probe in settings. Empty until pasted here. */
  mcpToken: string;
}

const DEFAULT_SETTINGS: Settings = {
  bucket: "",
  region: "us-east-1",
  accessKeyId: "",
  secretAccessKey: "",
  prefix: "",
  deviceId: "", // minted on first load: <device label> + a stable suffix (mobile: localStorage anchor)
  machineFingerprint: "",
  pollIntervalSec: 15,
  excludedFolders: [],
  unloadRules: [],
  maxDownloadMB: 10, // small by default → mobile stays lean; set 0 on desktop for the full vault
  verbose: false,
  mobileConcurrency: 8,
  desktopConcurrency: 50,
  syncPaused: false,
  loggingEnabled: false,
  pushNotifications: false,
  iotEndpoint: "",
  mcpToken: "",
};

interface PersistedData {
  settings: Settings;
}

/** Older builds embedded syncState in data.json — read once for migration into the state file. */
interface LegacyData {
  settings?: Settings;
  syncState?: SyncState;
}

/** Compact on-disk state: short keys + array entries, gzipped into its own file. Keeps data.json
 * small/copyable and avoids rewriting ~4 MB of plain JSON (20k files) on every sync. */
type CompactEntry = [hash: string, mtime: string] | [hash: string, mtime: string, s3VersionId: string];
/** Cloud-only index entry (Unload Design.md §6): [hash, mtime, size, rev, s3VersionId?]. */
type CompactCloud = [hash: string, mtime: string, size: number, rev: number] | [hash: string, mtime: string, size: number, rev: number, s3VersionId: string];
interface CompactState {
  r: number;
  f: Record<string, CompactEntry>;
  c?: Record<string, CompactCloud>;
}

function serializeState(s: SyncState): CompactState {
  const f: Record<string, CompactEntry> = {};
  for (const [p, st] of Object.entries(s.files)) {
    f[p] = st.s3VersionId ? [st.hash, st.mtime, st.s3VersionId] : [st.hash, st.mtime];
  }
  const out: CompactState = { r: s.lastSyncedRev, f };
  if (s.cloud && Object.keys(s.cloud).length) {
    const c: Record<string, CompactCloud> = {};
    for (const [p, e] of Object.entries(s.cloud)) {
      c[p] = e.s3VersionId ? [e.hash, e.mtime, e.size, e.rev, e.s3VersionId] : [e.hash, e.mtime, e.size, e.rev];
    }
    out.c = c;
  }
  return out;
}

function deserializeState(c: CompactState): SyncState {
  const files: Record<string, FileState> = {};
  for (const [p, e] of Object.entries(c.f ?? {})) {
    files[p] = { hash: e[0], mtime: e[1], s3VersionId: e[2] };
  }
  const cloud: Record<string, CloudEntry> = {};
  for (const [p, e] of Object.entries(c.c ?? {})) {
    cloud[p] = { hash: e[0], mtime: e[1], size: e[2], rev: e[3], s3VersionId: e[4] };
  }
  return { lastSyncedRev: c.r ?? 0, files, cloud };
}

/** Desktop-only: how long after launch the offline scan is armed. Keeps the first moments of a
 * session for the fast pull + quick-edit push; the scan (off the reconcile lock) then catches any
 * edits made outside the app while it was closed (§4.4). */
const OFFLINE_SCAN_DELAY_MS = 30_000;

/** A poll tick that lands more than this many intervals past the previous one means the device was
 * frozen in between (mobile suspend, laptop sleep) — the WebView is running again but its network
 * stack usually is not, and firing the cycle now just burns it on "Failed to fetch". */
const POLL_LATE_FACTOR = 2;
/** How long to let the network settle after a resume before the catch-up cycle. */
const RESUME_GRACE_MS = 1_500;

/** Returning to a device syncs immediately instead of waiting out the pending tick — that wait is
 * exactly the latency people notice. Throttled so alt-tabbing doesn't cost a cycle each time. */
const FOCUS_SYNC_MIN_GAP_MS = 5_000;
/** Consecutive background failures before a transient network error is worth a Notice. Resume
 * failures come in ones and recover on the next cycle; a real outage keeps counting. */
const TRANSIENT_QUIET_FAILURES = 3;

/** How long after the pending set changes its snapshot is written to disk (§4.4a). Short, because
 * the whole point is to survive an OS kill that gives no warning; cheap, because the file holds a
 * handful of paths — unlike state.json.gz, which is ~600 KB gzipped on a real vault and is why the
 * pending set does not simply live there. */
const PENDING_SAVE_DEBOUNCE_MS = 2_000;
/** Ceiling on the persisted list. A pending set this large is never "a few files created offline";
 * it is a bulk situation (first sync, resync, mass import) that the cycle in progress is already
 * pushing, and writing it every couple of seconds would cost as much as the state file. Truncated
 * rather than dropped: a partial hint still recovers most of the work. */
const PENDING_MAX = 5_000;

/** On-disk shape of the pending-work snapshot. Versioned so a future format change can be detected
 * rather than half-read. */
interface PendingFile {
  v: 1;
  dirty: string[];
  renames: [string, string][];
}

/** Network-level failure (the request never reached S3) as opposed to a protocol/logic error: fetch
 * rejects with TypeError, our own request timeout surfaces as AbortError. These are expected after a
 * resume and self-heal, so they don't deserve the same noise as a real fault. */
function isTransientNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  return err instanceof Error && err.name === "AbortError";
}

/** localStorage key holding this device's stable anchor (§4.2). Namespaced by plugin id; per-device
 * and never written to data.json, so it survives OS/WebView/app updates and isn't copied with the
 * bundle. */
const DEVICE_ANCHOR_KEY = "vault-s3-sync:device-anchor";

/**
 * Obsidian's own HTTP client, shaped like `fetch` so it can be handed to `probeMcp` (§4.15).
 *
 * Not a stylistic choice: the Lambda Function URL returns no CORS headers, and both the desktop
 * renderer and the mobile WebView enforce CORS on `fetch` — a plain fetch to the MCP endpoint fails
 * before it leaves the device. (S3 works only because `01-create-bucket.sh` configures bucket CORS.)
 * `requestUrl` goes through Obsidian's native stack, which is not subject to it.
 */
const obsidianFetch: typeof fetch = async (input, init) => {
  const res = await requestUrl({
    url: typeof input === "string" ? input : String(input),
    method: init?.method ?? "GET",
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: init?.body as string | undefined,
    throw: false, // a 401 is a meaningful answer here, not an exception
  });
  return new Response(res.status === 204 ? null : res.text, {
    status: res.status,
    headers: { "content-type": res.headers?.["content-type"] ?? "application/json" },
  });
};

export default class S3SyncPlugin extends Plugin {
  settings: Settings = DEFAULT_SETTINGS;
  logger!: SyncLogger;
  private syncState: SyncState = { lastSyncedRev: 0, files: {} };
  private engine: SyncEngine | null = null;
  private pushTimer: number | null = null;
  /** When the current burst of unpushed edits began; 0 when nothing is pending. Anchors the
   * max-wait that keeps a long typing session from starving the debounce (§4.4). */
  private pushFirstEditAt = 0;
  private pollTimer: number | null = null;
  /** Wall clock of the last poll tick, and the interval it was armed with — together they tell a
   * normal tick from one that fired after the device was frozen (§resume handling in startPolling). */
  private lastPollTick = 0;
  private pollIntervalMs = 0;
  /** Bumped by startPolling so a tick still awaiting its cycle can tell it has been superseded and
   * must not re-arm (§4.9a). */
  private pollGen = 0;
  /** True once the poll loop has been armed — the tier helpers and the focus trigger are no-ops
   * before that (unconfigured vault, or startup still waiting on the vault index). */
  private polling = false;
  /** Wall clock of the last observed movement (local edit, or a cycle that changed state). Drives
   * the ACTIVE poll tier; 0 means "nothing yet this session", which reads as idle. */
  private lastActivityAt = 0;
  /** Change-notification socket (§4.14); null when the feature is off or unconfigured. */
  private notifier: ChangeNotifier | null = null;
  /** Armed catch-up cycle after a resume; non-null means one is already pending, so the drift check
   * and the visibility event coalesce into a single sync instead of racing each other. */
  private resumeTimer: number | null = null;
  /** Pending desktop deferred-scan timer; null when none is armed (also nulled once it fires). */
  private offlineScanTimer: number | null = null;
  /** Single-flight guard so the deferred timer and a manual "Scan for external changes" can't overlap. */
  private offlineScanRunning = false;
  private foreignStateDetected = false;
  /** Pending work read from disk at load, handed to the first engine that is built and then cleared
   * (§4.4a). Null once consumed, so a later rebuildEngine carries over the LIVE set instead. */
  private pendingSeed: PendingWork | null = null;
  /** Debounce for the pending-work snapshot; null when no write is armed. */
  private pendingSaveTimer: number | null = null;
  /** Body of the last snapshot successfully written, so an unchanged set costs no disk write. */
  private pendingSaved = "";
  /** True until this device has ever persisted sync state — i.e. no state file existed on load and
   * none was migrated. Gates the engine's first-run "remote wins on collision" bootstrap so a fresh
   * device doesn't union-merge Obsidian's generated config defaults into the canonical settings. */
  private hadPriorState = false;

  async onload(): Promise<void> {
    const data = ((await this.loadData()) ?? {}) as LegacyData;
    this.settings = { ...DEFAULT_SETTINGS, ...data.settings };
    this.logger = new SyncLogger({
      adapter: this.app.vault.adapter,
      logPath: this.logPath(),
      enabled: () => this.settings.loggingEnabled,
    });
    this.syncState = await this.loadState(data.syncState);
    this.pendingSeed = await this.loadPending();
    await this.ensureDeviceIdentity();

    this.addSettingTab(new S3SyncSettingTab(this));
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.runSync("manual") });
    this.addCommand({
      id: "toggle-sync-pause",
      name: "Pause/resume sync",
      callback: () => void this.setSyncPaused(!this.settings.syncPaused),
    });
    this.addCommand({
      id: "scan-external-changes",
      name: "Scan for external changes",
      callback: () => void this.runOfflineScan("manual"),
    });
    this.addCommand({
      id: "export-starter-vault",
      name: "Export setup vault (for a new device)",
      callback: () => void this.exportStarterVault(),
    });
    this.addCommand({
      id: "version-history",
      name: "Version history of this note",
      checkCallback: (checking: boolean) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.configured()) return false;
        if (!checking) this.openVersionHistory(file.path);
        return true;
      },
    });
    // Undelete (Undelete Design.md §6): deleted files live on as tombstones + S3 object versions.
    this.addCommand({
      id: "restore-deleted-files",
      name: "Restore deleted files…",
      checkCallback: (checking: boolean) => {
        if (!this.configured()) return false;
        if (!checking) this.openDeletedFiles();
        return true;
      },
    });
    // Mirror Sync's context-menu affordance on our own history (§4.12). `file-menu` is the public
    // hook; Obsidian's own "Open version history" is Sync-only and has no API to extend.
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
        if (file instanceof TFolder && this.configured()) {
          if (this.unloadable(file.path)) {
            const unloaded = folderIsUnloaded(this.settings.unloadRules, file.path);
            menu.addItem((item) =>
              item
                .setTitle(unloaded ? "Load onto this device (S3 sync)" : "Unload from this device (S3 sync)")
                .setIcon(unloaded ? "lucide-cloud-download" : "lucide-cloud-off")
                .onClick(() => void (unloaded ? this.loadFolder(file.path) : this.unloadFolder(file.path))));
          }
          if (!this.engine?.isExcluded(file.path + "/")) {
            menu.addItem((item) =>
              item
                .setTitle("Deleted files in this folder (S3 sync)")
                .setIcon("lucide-archive-restore")
                .onClick(() => this.openDeletedFiles(file.path === "/" ? undefined : file.path)));
          }
          return;
        }
        if (!(file instanceof TFile) || !this.configured()) return;
        if (this.engine?.isExcluded(file.path)) return;
        menu.addItem((item) =>
          item
            .setTitle("Version history (S3 sync)")
            .setIcon("lucide-history")
            .onClick(() => this.openVersionHistory(file.path)));
      }),
    );
    // Obsidian Sync registers `sync:history` for the same job; this is the public equivalent.
    // registerCliHandler landed in 1.12.2, which is exactly why manifest.minAppVersion is pinned
    // there — Obsidian refuses to load a plugin below its own minAppVersion, so this is guaranteed
    // present. The check is kept as defence-in-depth: our primary channel is self-distribution
    // through the vault sync itself (§8), where a plugin that throws in onload takes sync down with
    // it and can no longer receive its own fix. Cheap insurance against an onload-fatal surprise.
    if (typeof this.registerCliHandler === "function") {
      this.registerCliHandler(
        "vault-s3-sync:history",
        "List S3 sync revisions of a vault file",
        {
          path: { value: "<path>", description: "Vault-relative file path" },
          total: { description: "Return the revision count only" },
        },
        (params) => this.cliHistory(params),
      );
      this.registerCliHandler(
        "vault-s3-sync:deleted",
        "List files deleted from the vault that can be restored",
        {
          folder: { value: "<path>", description: "Only this folder and its subfolders" },
          since: { value: "<YYYY-MM-DD>", description: "Only deletes on or after this date (default: last 90 days)" },
          all: { description: "Every deleted file, however old" },
        },
        (params) => this.cliDeleted(params),
      );
      this.registerCliHandler(
        "vault-s3-sync:undelete",
        "Restore a deleted file at its original path",
        {
          path: { value: "<path>", description: "Vault-relative path of the deleted file" },
          linked: { description: "Also restore deleted files the note links to" },
        },
        (params) => this.cliUndelete(params),
      );
    }
    this.addCommand({
      id: "force-sync-linked-files",
      name: "Download linked files missing on this device",
      checkCallback: (checking: boolean) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md" || !this.engine) return false;
        if (!checking) void this.forceSyncLinkedFiles(file);
        return true;
      },
    });

    // Unload (Unload Design.md §9): cloud-only folders, managed without typing paths.
    this.addCommand({
      id: "unload-note-folder",
      name: "Unload this note's folder from this device",
      checkCallback: (checking: boolean) => {
        const file = this.app.workspace.getActiveFile();
        const folder = file?.parent?.path;
        if (!file || !folder || folder === "/" || !this.engine || !this.unloadable(folder)) return false;
        if (!checking) {
          // Offer the note's folder and every ancestor — "this folder" is often one level too deep.
          const parts = folder.split("/");
          const chain = parts.map((_, i) => parts.slice(0, parts.length - i).join("/"));
          if (chain.length === 1) void this.unloadFolder(folder);
          else new FolderPickModal(this.app, chain, "Which folder to unload?", (f) => void this.unloadFolder(f)).open();
        }
        return true;
      },
    });
    this.addCommand({
      id: "load-folder",
      name: "Load an unloaded folder back onto this device",
      checkCallback: (checking: boolean) => {
        const folders = parseUnloadRules(this.settings.unloadRules)
          .filter((r) => !r.keep && !r.folder.includes("*"))
          .map((r) => r.folder);
        if (!this.engine || folders.length === 0) return false;
        if (!checking) new FolderPickModal(this.app, folders, "Folder to load back", (f) => void this.loadFolder(f)).open();
        return true;
      },
    });
    this.addCommand({
      id: "manage-unloaded-folders",
      name: "Manage cloud-only folders…",
      checkCallback: (checking: boolean) => {
        if (!this.engine) return false;
        if (!checking) new UnloadManageModal(this.unloadHost()).open();
        return true;
      },
    });

    // vault change tracking (§2.2) — events don't fire while the app is closed
    const onChange = (file: TAbstractFile) => {
      if (!(file instanceof TFile)) return;
      this.engine?.markDirty(file.path);
      this.noteLocalChange(file.path);
    };
    this.registerEvent(this.app.vault.on("create", (file) => {
      onChange(file);
      if (file instanceof TFile) this.checkCloudNameCollision(file);
    }));
    this.registerEvent(this.app.vault.on("modify", onChange));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      onChange(file);
      if (file instanceof TFolder) this.warnPartialFolderOp(file.path, "deleted");
    }));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFolder) this.warnPartialFolderOp(oldPath, "moved");
        // Record the rename so the old path's tombstone carries `renamedTo`: other devices
        // fold a divergent copy of `old` onto `new` instead of resurrecting it.
        if (file instanceof TFile) this.engine?.recordRename(oldPath, file.path);
        this.engine?.markDirty(oldPath); // tombstone old path
        if (file instanceof TFile) this.engine?.markDirty(file.path);
        this.noteLocalChange(oldPath);
      }),
    );

    // Coming back to the app after it was backgrounded is the other half of the resume story: on
    // Android the poll timer may not have ticked at all while frozen, so the drift check in
    // startPolling has nothing to notice. Only act when a poll is actually due — a quick app switch
    // shouldn't trigger an extra cycle.
    this.registerDomEvent(document, "visibilitychange", () => {
      // Backgrounded/closed: flush any debounced edit now so a "quick edit then close" (common on
      // mobile, inside the 5 s debounce) ships before the OS suspends the app rather than stranding.
      if (document.visibilityState === "hidden") {
        this.flushPendingPush();
        // Backgrounded is when mobile gets killed. Land the snapshot NOW rather than at the end of
        // the debounce window, which the OS may not grant us (§4.4a).
        void this.savePending();
        // Drop the notification socket: mobile is about to be suspended and the connection dies
        // with it anyway, so holding it open only bills connection-minutes for a dead link (§4.14).
        this.notifier?.stop();
        return;
      }
      this.rebuildNotifier(); // back in the foreground: re-establish the socket
      if (this.pollTimer === null) return;
      // Visible again: re-arm so the loop leaves the BACKGROUND tier immediately rather than after
      // one more long tick (§4.9a). Only sync from here when a poll is genuinely due — a quick app
      // switch shouldn't trigger an extra cycle, and `focus` covers the desktop case anyway.
      if (Date.now() - this.lastPollTick < this.pollIntervalMs) {
        this.startPolling();
        return;
      }
      this.lastPollTick = Date.now();
      this.scheduleResumeSync();
      this.startPolling();
    });

    // Desktop app-switching raises `focus` without ever changing visibilityState, so this is the
    // only signal for "the user came back to this window" (§4.9a).
    this.registerDomEvent(window, "focus", () => this.onReturnToDevice());

    // defer startup sync until the vault index is ready
    this.app.workspace.onLayoutReady(() => void this.startup());
    // O(rules) — no vault walk. Nothing at all when nothing is unloaded.
    this.refreshUnloadBadges();
  }

  onunload(): void {
    this.unloadBadgeEl?.remove();
    // Best-effort flush before teardown so a debounced edit isn't lost when the app quits/reloads.
    // Kick it BEFORE clearing pushTimer (flushPendingPush cancels the debounce and syncs now).
    this.flushPendingPush();
    void this.savePending(); // best-effort: record what the flush above won't have shipped in time
    if (this.pushTimer) window.clearTimeout(this.pushTimer);
    this.polling = false;
    this.notifier?.stop();
    if (this.pollTimer) window.clearTimeout(this.pollTimer); // self-rescheduling timeout, not an interval
    if (this.resumeTimer) window.clearTimeout(this.resumeTimer);
    this.clearOfflineScan();
    void this.logger?.flush(); // best-effort: land any buffered lines before teardown
  }

  configured(): boolean {
    return !!(this.settings.bucket && this.settings.accessKeyId && this.settings.secretAccessKey);
  }

  /** A storage adapter over the configured vault prefix, or null when the vault is unconfigured.
   * The engine keeps its own (rebuilt on every settings change); this is for one-off reads outside
   * the sync path, such as the MCP connection document in settings. */
  createStorage(): S3FetchAdapter | null {
    if (!this.configured()) return null;
    return new S3FetchAdapter({
      bucket: this.settings.bucket,
      region: this.settings.region,
      accessKeyId: this.settings.accessKeyId,
      secretAccessKey: this.settings.secretAccessKey,
      prefix: this.settings.prefix,
    });
  }

  // -------------------------------------------------- device identity (§4.2)
  /** A stable, per-device token minted once and kept in this device's localStorage — never written to
   * data.json, so it isn't copied with the bundle AND doesn't fluctuate when the OS/WebView/app
   * updates (unlike the User-Agent, which embeds version numbers). It's cleared only by an app
   * reinstall / cache wipe, which correctly reads as a new device. Anchors both the mobile
   * fingerprint and the deviceId suffix. */
  private deviceAnchor(): string {
    try {
      let anchor = window.localStorage.getItem(DEVICE_ANCHOR_KEY) || "";
      if (!anchor) {
        anchor = Math.random().toString(36).slice(2, 10);
        window.localStorage.setItem(DEVICE_ANCHOR_KEY, anchor);
      }
      return anchor;
    } catch {
      // No localStorage → derive a stable-ish token from the model so we at least don't fluctuate on
      // version bumps (weaker copy detection, but the phantom-resync bug stays fixed).
      return this.slug(mobileModelFromUA(navigator.userAgent || ""));
    }
  }

  /** A fingerprint of the physical device — recomputed at runtime, never read from data.json, so a
   * copied bundle can't fake it. Desktop uses the OS hostname; mobile uses the localStorage anchor
   * (the UA is version-tainted and was minting phantom new devices — §4.2). */
  private computeFingerprint(): string {
    const req = (window as unknown as { require?: (m: string) => { hostname(): string } }).require;
    if (!Platform.isMobile && req) {
      try {
        return "host:" + req("os").hostname();
      } catch {
        /* fall through to the anchor */
      }
    }
    return "anchor:" + this.deviceAnchor();
  }

  private slug(s: string): string {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "device";
  }

  /** Human-readable device label: hostname on desktop, phone model on mobile (§4.2). */
  private deviceLabel(): string {
    const req = (window as unknown as { require?: (m: string) => { hostname(): string } }).require;
    if (!Platform.isMobile && req) {
      try {
        const host = String(req("os").hostname()).split(".")[0];
        if (host) return this.slug(host);
      } catch {
        /* fall through */
      }
    }
    return this.slug(mobileModelFromUA(navigator.userAgent || ""));
  }

  /** `<label>-<suffix>`, unique by design even across identical hardware. On mobile the suffix is the
   * stable device anchor, so the id reads `<phone-model>-<anchor>` and survives updates; on desktop
   * it's a random nibble to disambiguate identical hostnames. */
  private mintDeviceId(): string {
    const suffix = Platform.isMobile
      ? this.deviceAnchor().slice(0, 4)
      : Math.random().toString(36).slice(2, 6);
    return `${this.deviceLabel()}-${suffix}`;
  }

  /** Mint an id on first run; if the stored fingerprint says this data.json came from a different
   * machine, regenerate the id AND reset the cursor so startup does a clean full resync. */
  private async ensureDeviceIdentity(): Promise<void> {
    const fp = this.computeFingerprint();
    let changed = false;
    if (!this.settings.deviceId) {
      this.settings.deviceId = this.mintDeviceId();
      this.settings.machineFingerprint = fp;
      changed = true;
    } else if (!this.settings.machineFingerprint || this.settings.machineFingerprint.startsWith("ua:")) {
      // Upgrade in place: from a build with no fingerprint, or the old fluctuating `ua:` scheme that
      // caused this very bug. Adopt the stable fingerprint and keep the id — no phantom foreign-state
      // resync on the upgrade itself. Copy detection resumes normally afterward.
      this.settings.machineFingerprint = fp;
      changed = true;
    } else if (this.settings.machineFingerprint !== fp) {
      this.settings.deviceId = this.mintDeviceId();
      this.settings.machineFingerprint = fp;
      // Foreign state (this vault was copied/restored onto another machine, or the OS was
      // reinstalled): re-mint the id so delta attribution and echo suppression can't collide with
      // the device this copy came from, and rewind the cursor for a cold full pull — but KEEP the
      // file baselines. They are content-addressed (`path → {hash, s3VersionId}`), so every entry
      // whose hash still matches the file on disk is a valid merge base; applyRemote re-hashes each
      // file anyway, so a stale entry costs nothing while a correct one turns the whole restore into
      // ordinary clean fast-forwards. Dropping them used to leave every colliding note with NO merge
      // base, and `unionMerge("", local, remote)` keeps both sides of every changed line — which is
      // how a Mac rebuild duplicated every rolled-forward recurring task in the vault.
      this.syncState = { lastSyncedRev: 0, files: this.syncState.files };
      this.foreignStateDetected = true;
      changed = true;
    }
    if (changed) await this.persistSettings();
    if (this.foreignStateDetected) await this.persistState();
  }

  /** Package an empty vault + this plugin (preconfigured, no per-device state) into a zip and hand
   * it to the OS — share sheet on mobile, download on desktop. Runs on any device, no CLI needed. */
  async exportStarterVault(): Promise<void> {
    if (!this.configured()) {
      new Notice("S3 Vault Sync: set the bucket and access keys first.");
      return;
    }
    try {
      const dir = this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`;
      const adapter = this.app.vault.adapter;
      const mainJs = new Uint8Array(await adapter.readBinary(normalizePath(`${dir}/main.js`)));
      const manifestJson = await adapter.read(normalizePath(`${dir}/manifest.json`));
      // Optional: an install from before styles.css existed simply has none to copy.
      const stylesPath = normalizePath(`${dir}/styles.css`);
      const stylesCss = (await adapter.exists(stylesPath)) ? await adapter.read(stylesPath) : undefined;

      // Export = plugin DEFAULTS + this device's connection fields. Identity is cleared so the new
      // device mints its own, and no state file is included → clean full pull on first run. Sync is
      // paused so the user can enable/configure plugins on the new device before the first sync —
      // they resume it (settings toggle or "Pause/resume sync" command) when ready.
      const settings: Settings = {
        ...DEFAULT_SETTINGS,
        bucket: this.settings.bucket,
        region: this.settings.region,
        accessKeyId: this.settings.accessKeyId,
        secretAccessKey: this.settings.secretAccessKey,
        prefix: this.settings.prefix,
        syncPaused: true,
      };
      const dataJson = JSON.stringify({ settings } satisfies PersistedData, null, 2) + "\n";

      const vaultName = safeVaultName(this.app.vault.getName());
      new Notice("Building vault zip…");
      const zip = buildStarterZip({
        vaultName,
        pluginId: this.manifest.id,
        mainJs,
        manifestJson,
        stylesCss,
        dataJson,
      });
      const how = await deliverFile(zip, `${vaultName}.zip`);
      if (how === "shared") new Notice(`${vaultName}.zip ready — choose where to send it.`);
      else if (how === "downloaded") new Notice(`Saved ${vaultName}.zip to your downloads.`);
    } catch (err) {
      this.logger.error("starter export failed", err);
      new Notice(`Setup vault export failed: ${String(err)}`);
    }
  }

  /** Toggle the pause gate. Resuming persists first, then kicks an immediate sync and (re)starts
   * the poll so tracked-but-unpushed edits flush right away. Pausing just persists the flag. */
  async setSyncPaused(paused: boolean): Promise<void> {
    this.settings.syncPaused = paused;
    await this.persistSettings();
    this.logger.info(paused ? "sync paused by user" : "sync resumed by user");
    this.rebuildNotifier(); // pausing drops the socket; resuming re-establishes it (§4.14)
    if (paused) {
      new Notice("S3 Vault Sync paused — no syncing until you resume.");
    } else {
      new Notice("S3 Vault Sync resumed.");
      this.startPolling();
      void this.runSync("manual");
      // Desktop: the deferred scan may have been skipped while paused (or never armed if paused at
      // launch) — re-arm it so external-edit catch-up still happens once syncing is back on.
      if (!Platform.isMobile) this.scheduleOfflineScan();
    }
  }

  /** Full reconcile: forget the cursor, re-pull all of S3, re-scan the whole vault (§4.5).
   *
   * Reachable ONLY from the red "Resync" button in settings — deliberately not a command. In the
   * palette it sat one fuzzy match away from "Sync now" (typing `sync` matched both "Sync now" and
   * "Re**sync** everything from S3"), which is a bad way to reach the most destructive-looking
   * action the plugin has. The settings button carries the warning styling and the explanation of
   * what it does; the palette entry carried neither. */
  async resyncEverything(): Promise<void> {
    if (!this.engine) {
      new Notice("S3 Vault Sync: not configured");
      return;
    }
    if (this.settings.syncPaused) {
      new Notice("S3 Vault Sync is paused — resume it in settings before resyncing.");
      return;
    }
    this.logger.info("manual resync started");
    try {
      await this.engine.resyncEverything();
      this.logger.info("manual resync finished");
    } catch (err) {
      this.logger.error("resync failed", err);
      new Notice(`S3 resync failed: ${String(err)}`);
    }
    void this.logger.uploadIfDirty();
  }

  /** Collect the link/embed targets of a note as Obsidian linkpaths. Uses BOTH the resolved-links
   * map (present files) and the raw links/embeds in the metadata cache — the latter is what surfaces
   * targets that aren't downloaded locally yet (the whole reason to force them). Heading/block
   * subpaths (#…, #^…) are stripped so we match on the file path alone. */
  private resolveLinkCandidates(file: TFile): string[] {
    const out = new Set<string>();
    const resolved = this.app.metadataCache.resolvedLinks[file.path] ?? {};
    for (const dest of Object.keys(resolved)) out.add(dest);
    const cache = this.app.metadataCache.getFileCache(file);
    for (const ref of [...(cache?.links ?? []), ...(cache?.embeds ?? [])]) {
      const linkpath = getLinkpath(ref.link);
      if (linkpath) out.add(linkpath);
    }
    return [...out];
  }

  /** Command: force-download every file linked/embedded by the active note, ignoring this device's
   * download-size cap. Lets a mobile user pull a note's oversized attachments on demand. */
  async forceSyncLinkedFiles(file: TFile): Promise<void> {
    if (!this.engine) {
      new Notice("S3 Vault Sync: not configured");
      return;
    }
    const candidates = this.resolveLinkCandidates(file);
    if (candidates.length === 0) {
      new Notice("S3 Vault Sync: this note has no linked files.");
      return;
    }
    new Notice(`S3 Vault Sync: force-downloading ${candidates.length} linked file(s)…`);
    try {
      const r = await this.engine.forceDownloadPaths(candidates);
      const parts = [`downloaded ${r.downloaded}`];
      if (r.upToDate) parts.push(`${r.upToDate} already present`);
      if (r.notFound.length) parts.push(`${r.notFound.length} not found in cloud`);
      new Notice(`S3 Vault Sync: ${parts.join(", ")}.`);
    } catch (err) {
      this.logger.error("force download failed", err);
      new Notice(`S3 Vault Sync: force download failed — ${String(err)}`);
    }
  }

  // -------------------------------------------------- version history (§4.12)
  /** Open the history panel for a vault path — one S3 ListObjectVersions, no journal scan (§2.9). */
  openVersionHistory(path: string): void {
    if (!this.configured()) {
      new Notice("S3 Vault Sync: set the bucket and access keys first.");
      return;
    }
    new VersionHistoryModal(this.app, {
      storage: new S3FetchAdapter({
        bucket: this.settings.bucket,
        region: this.settings.region,
        accessKeyId: this.settings.accessKeyId,
        secretAccessKey: this.settings.secretAccessKey,
        prefix: this.settings.prefix,
      }),
      path,
      log: (level, msg) => this.logger.log(level, msg),
      backupBeforeWrite: (p) => this.recoverySnapshot(p),
      // A restore is an ordinary local edit: mark it dirty and let the DEBOUNCED push publish it,
      // so history stays append-only. Deliberately no immediate sync — a restore is usually the
      // start of editing rather than the end, and forcing a cycle published the restored text
      // before the user could touch it. The debounce (§4.4) coalesces restore-then-edit into one
      // revision.
      afterRestore: () => {
        this.engine?.markDirty(path);
      },
    }).open();
  }

  /**
   * Push the CURRENT local bytes of a path into Obsidian's **File recovery** store before sync (or a
   * restore) overwrites them (§4.12).
   *
   * `file-recovery` is a core plugin reached through `app.internalPlugins`, which is NOT part of the
   * public API — Obsidian's own Sync calls the same `forceAdd` before restoring a version. Everything
   * here is therefore feature-detected and best-effort: if the shape ever changes, we lose the extra
   * safety net, never the sync. Snapshots are device-local and cover `.md`/`.canvas` only.
   */
  private async recoverySnapshot(path: string): Promise<void> {
    const ext = path.split(".").pop()?.toLowerCase();
    if (ext !== "md" && ext !== "canvas") return;
    try {
      const internal = (this.app as unknown as {
        internalPlugins?: {
          getEnabledPluginById(id: string): { forceAdd?(path: string, data: string): Promise<void> } | null;
        };
      }).internalPlugins;
      const recovery = internal?.getEnabledPluginById("file-recovery");
      if (!recovery?.forceAdd) return;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) return;
      // forceAdd takes the PATH, not the TFile: it stores `{path, ts, data}` straight into IndexedDB,
      // and a TFile there fails the structured clone (it reaches app internals, which hold functions).
      // Obsidian's own restore path calls it the same way.
      await recovery.forceAdd(file.path, await this.app.vault.read(file));
    } catch (err) {
      this.logger.log("warn", `file-recovery snapshot skipped for ${path}: ${String(err)}`);
    }
  }

  /** `vault-s3-sync:history` — the CLI equivalent of the panel (Sync exposes `sync:history`). */
  private async cliHistory(params: Record<string, string>): Promise<string> {
    if (!this.configured()) return "S3 Vault Sync is not configured.";
    const path = params.path || this.app.workspace.getActiveFile()?.path;
    if (!path) return "Pass --path <path>, or open the file first.";
    const storage = new S3FetchAdapter({
      bucket: this.settings.bucket,
      region: this.settings.region,
      accessKeyId: this.settings.accessKeyId,
      secretAccessKey: this.settings.secretAccessKey,
      prefix: this.settings.prefix,
    });
    const versions = await readStoredVersions(storage, path);
    if (params.total === "true") return String(versions.length);
    if (versions.length === 0) return `No stored versions for ${path}`;
    const lines = versions.map((v) => {
      const when = v.at.toISOString().replace("T", " ").slice(0, 19);
      const size = `${v.size} B`.padStart(10);
      return `${when}  ${size}  ${v.versionId}${v.isLatest ? "  (current)" : ""}`;
    });
    return [path, ...lines].join("\n");
  }

  // -------------------------------------------------- undelete (Undelete Design.md)
  private makeStorage(): S3FetchAdapter {
    return new S3FetchAdapter({
      bucket: this.settings.bucket,
      region: this.settings.region,
      accessKeyId: this.settings.accessKeyId,
      secretAccessKey: this.settings.secretAccessKey,
      prefix: this.settings.prefix,
    });
  }

  private writerLabel(by: string): string {
    if (by === this.settings.deviceId) return "this device";
    if (by === "git-sync") return "GitHub (git-sync)";
    return by;
  }

  /** The vault side of a restore. Writes go through the Vault API, so the metadata cache, open
   * views and our own change tracking see ordinary create/modify/delete events; the push debounce
   * then publishes them (decision §13.1 — no forced cycle). */
  private undeleteHost(): UndeleteHost {
    const vault = this.app.vault;
    const toBuf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    return {
      storage: this.makeStorage(),
      isExcluded: (p) => this.engine?.isExcluded(p) ?? false,
      listLocal: () => vault.getFiles().map((f) => ({ path: f.path, ctime: f.stat.ctime, size: f.stat.size })),
      readLocal: async (p) => {
        try {
          return new Uint8Array(await vault.adapter.readBinary(p));
        } catch {
          return null;
        }
      },
      create: async (p, bytes) => {
        const parts = p.split("/").slice(0, -1);
        for (let i = 1; i <= parts.length; i++) {
          const dir = parts.slice(0, i).join("/");
          if (!(await vault.adapter.exists(dir))) await vault.createFolder(dir);
        }
        await vault.createBinary(p, toBuf(bytes));
      },
      overwrite: async (p, bytes) => {
        const file = vault.getAbstractFileByPath(p);
        if (file instanceof TFile) {
          await this.recoverySnapshot(p);
          await vault.modifyBinary(file, toBuf(bytes));
        } else {
          await vault.adapter.writeBinary(p, toBuf(bytes));
        }
      },
      trash: async (p) => {
        const file = vault.getAbstractFileByPath(p);
        if (!(file instanceof TFile)) throw new Error("not in the vault index");
        // Respects Settings → Files and links → Deleted files (system trash / .trash / permanent).
        await this.app.fileManager.trashFile(file);
      },
      retarget: async (from, to) => {
        const target = vault.getAbstractFileByPath(to);
        if (!(target instanceof TFile)) return;
        const leaves: import("obsidian").WorkspaceLeaf[] = [];
        this.app.workspace.iterateAllLeaves((leaf) => {
          if ((leaf.view as { file?: TFile | null }).file?.path === from) leaves.push(leaf);
        });
        for (const leaf of leaves) await leaf.openFile(target);
      },
      markDirty: (p) => {
        this.engine?.markDirty(p);
        this.noteLocalChange(p);
      },
      log: (level, msg) => this.logger.log(level, msg),
    };
  }

  /** Deleted files modal (§6): settings button, command, folder menu. */
  openDeletedFiles(folder?: string): void {
    if (!this.configured()) {
      new Notice("S3 Vault Sync: set the bucket and access keys first.");
      return;
    }
    new UndeleteModal(this.app, {
      undeleter: new Undeleter(this.undeleteHost()),
      ...(folder ? { folder } : {}),
      deviceLabel: (by) => this.writerLabel(by),
      log: (level, msg) => this.logger.log(level, msg),
    }).open();
  }

  /** `vault-s3-sync:deleted` — one line per deleted file: time, device, path. */
  private async cliDeleted(params: Record<string, string>): Promise<string> {
    if (!this.configured()) return "S3 Vault Sync is not configured.";
    const { events } = await new Undeleter(this.undeleteHost()).load();
    const folder = (params.folder ?? "").replace(/\/+$/, "");
    const since = params.all === "true"
      ? Number.NEGATIVE_INFINITY
      : params.since
        ? Date.parse(params.since)
        : Date.now() - 90 * 24 * 3600 * 1000;
    if (Number.isNaN(since)) return `Can't read --since ${params.since}; use YYYY-MM-DD.`;
    const lines: string[] = [];
    for (const ev of events) {
      const t = deletedTime(ev);
      if ((t ?? Number.NEGATIVE_INFINITY) < since) continue;
      for (const f of ev.files) {
        if (folder && f.path !== folder && !f.path.startsWith(folder + "/")) continue;
        const when = f.at
          ? f.at.replace("T", " ").slice(0, 19)
          : f.before ? `before ${f.before.slice(0, 10)}` : "unknown time";
        lines.push(`${when}  ${this.writerLabel(f.by)}  ${f.path}${f.emptied ? "  (emptied)" : ""}`);
      }
    }
    return lines.length ? lines.join("\n") : "No deleted files.";
  }

  /** `vault-s3-sync:undelete --path <p> [--linked]` — the modal's defaults, without the modal: the
   * latest version, empty placeholders elsewhere removed, placeholders with text kept. */
  private async cliUndelete(params: Record<string, string>): Promise<string> {
    if (!this.configured()) return "S3 Vault Sync is not configured.";
    const path = (params.path ?? "").replace(/^\/+/, "");
    if (!path) return "Pass --path <path> of the deleted file.";
    const u = new Undeleter(this.undeleteHost());
    const listing = await u.load();
    let row: UndeleteRow | undefined;
    for (const ev of listing.events) row ??= ev.files.find((f) => canonicalKey(f.path) === canonicalKey(path));
    if (!row) return `${path} is not a deleted file. List them with vault-s3-sync:deleted.`;
    const files = [{ path: row.path }];
    if (params.linked === "true") {
      const { restore } = await u.versions(row.path);
      const bytes = restore ? await u.content(row.path, restore) : null;
      if (bytes) {
        const text = new TextDecoder().decode(bytes);
        for (const l of u.linkedDeleted(row.path, text, listing)) files.push({ path: l.path });
      }
    }
    const placeholders = await u.placeholders(row);
    const report = await u.restore({
      files,
      removePlaceholders: placeholders
        .filter((p) => p.blank && !p.samePath && p.local)
        .map((p) => ({ path: p.path, replacedBy: row!.path })),
    });
    return describeReport(report);
  }

  // -------------------------------------------------- unload (Unload Design.md)
  private unloadBadgeEl: HTMLStyleElement | null = null;

  /** The config dir and excluded folders can't be unloaded: the first carries this plugin and every
   * device's settings, the second already isn't synced at all. */
  private unloadable(folder: string): boolean {
    const f = normalizeFolder(folder);
    const config = this.app.vault.configDir;
    if (!f || f === config || f.startsWith(config + "/")) return false;
    return !this.engine?.isExcluded(f + "/");
  }

  unloadHost(): UnloadHost {
    return {
      app: this.app,
      rules: () => this.settings.unloadRules,
      cloudOnly: () => this.engine?.cloudOnlyFiles() ?? {},
      residentPaths: () => Object.keys(this.syncState.files),
      unloadFolder: (f) => this.unloadFolder(f),
      loadFolder: (f) => this.loadFolder(f),
      evictResident: () => this.applyUnloadRules(this.settings.unloadRules, { evict: true, fetch: false }),
      applyRules: (lines) => this.applyUnloadRules(lines, { evict: true, fetch: true, confirm: true }),
    };
  }

  /** Folder menu / command: keep `folder` in the cloud only on this device. */
  async unloadFolder(folder: string): Promise<void> {
    const f = normalizeFolder(folder);
    if (!this.engine || !this.unloadable(f)) return;
    const lines = setFolderUnloaded(this.settings.unloadRules, f, true);
    const prefix = canonicalKey(f) + "/";
    const here = this.app.vault.getFiles().filter((x) => canonicalKey(x.path).startsWith(prefix));
    const bytes = here.reduce((n, x) => n + x.stat.size, 0);
    const ok = await confirmDialog(
      this.app,
      `Unload "${f}" from this device?`,
      [
        `${here.length} file${here.length === 1 ? "" : "s"} (${formatBytes(bytes)}) will be removed from ` +
          "this device. They stay in the cloud and on your other devices.",
        "Notes you create or edit in this folder still sync. Files with changes that aren't " +
          "uploaded yet are kept until they are.",
        "Load it back any time from the folder's menu or “Manage cloud-only folders…”.",
      ],
      "Unload",
    );
    if (!ok) return;
    await this.applyUnloadRules(lines, { evict: true, fetch: false });
  }

  /** Folder menu / command: bring `folder` back onto this device. */
  async loadFolder(folder: string): Promise<void> {
    const f = normalizeFolder(folder);
    if (!this.engine) return;
    await this.applyUnloadRules(setFolderUnloaded(this.settings.unloadRules, f, false), { evict: false, fetch: true });
  }

  /** Persist new rules, swap them into the live engine and move the bytes: evict what became
   * unloaded, fetch what became loaded. */
  async applyUnloadRules(
    lines: string[],
    what: { evict: boolean; fetch: boolean; confirm?: boolean },
  ): Promise<void> {
    if (!this.engine) {
      new Notice("S3 Vault Sync: not configured");
      return;
    }
    if (this.settings.syncPaused) {
      new Notice("S3 Vault Sync is paused — resume it before unloading or loading folders.");
      return;
    }
    if (what.confirm) {
      const ok = await confirmDialog(
        this.app,
        "Apply unload rules?",
        ["Files in folders these rules unload are removed from this device (they stay in the cloud); " +
          "folders they no longer unload are downloaded."],
        "Apply",
      );
      if (!ok) return;
    }
    this.settings.unloadRules = lines;
    await this.persistSettings();
    this.engine.setUnloadRules(lines);
    this.refreshUnloadBadges();
    try {
      const parts: string[] = [];
      if (what.evict) {
        new Notice("S3 Vault Sync: unloading…");
        const r = await this.engine.evictUnloadedFiles();
        parts.push(`${r.evicted} file${r.evicted === 1 ? "" : "s"} removed from this device (${formatBytes(r.bytes)})`);
        if (r.kept.length) parts.push(`${r.kept.length} kept — changes not uploaded yet`);
      }
      if (what.fetch) {
        new Notice("S3 Vault Sync: loading…");
        const r = await this.engine.fetchMissingFiles();
        parts.push(`${r.downloaded} file${r.downloaded === 1 ? "" : "s"} downloaded`);
      }
      new Notice(`S3 Vault Sync: ${parts.join("; ")}.`);
    } catch (err) {
      this.logger.error("unload/load failed", err);
      new Notice(`S3 Vault Sync: unload/load failed — ${String(err)}`);
    }
  }

  /** ☁ after each unloaded folder's name in the file explorer — one injected stylesheet keyed on the
   * explorer's `data-path` attribute (no DOM patching; degrades to "no badge" if the markup changes).
   * Wildcard rules aren't badged: they don't name one folder. */
  refreshUnloadBadges(): void {
    const rules = parseUnloadRules(this.settings.unloadRules);
    const folders = rules
      .filter((r) => !r.keep && !r.folder.includes("*"))
      .map((r) => r.folder)
      .filter((f) => folderIsUnloaded(this.settings.unloadRules, f));
    if (folders.length === 0) {
      this.unloadBadgeEl?.remove();
      this.unloadBadgeEl = null;
      return;
    }
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const css = folders
      .map((f) => `.nav-folder-title[data-path="${esc(f)}" i] .nav-folder-title-content::after`)
      .join(",\n") + ' { content: " ☁"; opacity: 0.6; }';
    if (!this.unloadBadgeEl) {
      this.unloadBadgeEl = document.head.createEl("style", { attr: { id: "vault-s3-sync-unload-badges" } });
    }
    this.unloadBadgeEl.textContent = css;
  }

  /** Same name, different folder (§7.3): a fresh note whose name matches a cloud-only note. An EMPTY
   * one is almost always a click on a link that didn't resolve because the target isn't here — offer
   * the real note instead. One with content only gets a Notice; we never touch what the user wrote. */
  private checkCloudNameCollision(file: TFile): void {
    const engine = this.engine;
    // Obsidian fires `create` for every file while the vault loads — that is not a user creating a
    // note, and scanning the index per file there would cost O(files × cloud-only) at startup.
    if (!this.app.workspace.layoutReady) return;
    if (!engine || file.extension !== "md" || engine.applying.has(file.path)) return;
    const cloud = engine.cloudOnlyFiles();
    const name = canonicalKey(file.name);
    let match: string | undefined;
    for (const p of Object.keys(cloud)) {
      if (canonicalKey(p.split("/").pop() ?? "") === name && canonicalKey(p) !== canonicalKey(file.path)) {
        if (!match || p.length < match.length) match = p; // Obsidian's shortest-path tiebreak
      }
    }
    if (!match) return;
    const cloudPath = match;
    if (file.stat.size > 0) {
      new Notice(`S3 Vault Sync: a note named "${file.basename}" also exists in the cloud at ${cloudPath} (not on this device).`, 8000);
      return;
    }
    new CloudNoteModal(this.app, file.path, cloudPath, () => void this.swapForCloudNote(file, cloudPath)).open();
  }

  private async swapForCloudNote(stub: TFile, cloudPath: string): Promise<void> {
    if (!this.engine) return;
    try {
      const r = await this.engine.forceDownloadPaths([cloudPath]);
      if (r.downloaded + r.upToDate === 0) {
        new Notice(`S3 Vault Sync: couldn't download ${cloudPath}.`);
        return;
      }
      // The pull wrote through the adapter; give the vault index a moment to see the new file.
      let target: TAbstractFile | null = null;
      for (let i = 0; i < 30 && !(target instanceof TFile); i++) {
        target = this.app.vault.getAbstractFileByPath(cloudPath);
        if (!(target instanceof TFile)) await new Promise((res) => window.setTimeout(res, 100));
      }
      if (stub.stat.size === 0 && this.app.vault.getAbstractFileByPath(stub.path)) await this.app.vault.delete(stub);
      if (target instanceof TFile) await this.app.workspace.getLeaf(false).openFile(target);
    } catch (err) {
      this.logger.error("download cloud note failed", err);
      new Notice(`S3 Vault Sync: download failed — ${String(err)}`);
    }
  }

  /** A folder rename/delete on this device only ever touches the files this device HOLDS. Say so
   * when the folder also has cloud-only files, which stay where they are (§7.4). */
  private warnPartialFolderOp(folder: string, verb: "moved" | "deleted"): void {
    if (!this.engine) return;
    const { cloud } = folderStats(
      { cloudOnly: () => this.engine?.cloudOnlyFiles() ?? {}, residentPaths: () => [] },
      folder,
    );
    if (cloud === 0) return;
    new Notice(
      `S3 Vault Sync: only the files on this device were ${verb}. ${cloud} cloud-only file` +
        `${cloud === 1 ? "" : "s"} remain in "${folder}" — load the folder first to ${verb === "moved" ? "move" : "delete"} all of it.`,
      10000,
    );
  }

  /** Folders just removed from the excluded list: fetch their cloud files (older than the cursor, so
   * no ordinary pull lists them) and publish what was created locally meanwhile (Unload Design §12). */
  async reenableFolders(folders: string[]): Promise<void> {
    if (!this.engine || this.settings.syncPaused) return;
    try {
      const r = await this.engine.fetchMissingFiles(folders);
      new Notice(`S3 Vault Sync: re-enabled ${folders.join(", ")} — ${r.downloaded} file(s) downloaded.`);
    } catch (err) {
      this.logger.error("re-enable folders failed", err);
      new Notice(`S3 Vault Sync: re-enabling folders failed — ${String(err)}`);
    }
  }

  rebuildEngine(): void {
    // Unpublished work the outgoing engine is holding. A settings change rebuilds the engine, and
    // the replacement starts with an empty dirty set — without this hand-over those edits would be
    // dropped on the floor (§4.4a). Left untouched when we go unconfigured, so the snapshot on disk
    // stays the record of what is owed.
    const prior = this.engine;
    if (!this.configured()) {
      this.engine = null;
      this.logger.setRemote(null, this.settings.deviceId);
      return;
    }
    const isMobile = (this.app as unknown as { isMobile?: boolean }).isMobile === true;
    const storage = new S3FetchAdapter({
      bucket: this.settings.bucket,
      region: this.settings.region,
      accessKeyId: this.settings.accessKeyId,
      secretAccessKey: this.settings.secretAccessKey,
      prefix: this.settings.prefix,
    });
    this.logger.setRemote(storage, this.settings.deviceId);
    this.engine = new SyncEngine(
      this.app.vault,
      storage,
      this.syncState,
      {
        deviceId: this.settings.deviceId,
        log: (level, msg) => this.logger.log(level, msg),
        selfDir: this.manifest.dir ?? ".obsidian/plugins/vault-s3-sync",
        excludedFolders: this.settings.excludedFolders,
        unloadRules: this.settings.unloadRules,
        maxDownloadBytes: this.settings.maxDownloadMB > 0
          ? Math.round(this.settings.maxDownloadMB * 1024 * 1024)
          : 0,
        concurrency: isMobile ? this.settings.mobileConcurrency : this.settings.desktopConcurrency,
        verbose: this.settings.verbose,
        // Fresh device (never synced) that isn't inheriting a copied state: let the first pull take
        // remote as-is on collisions instead of union-merging Obsidian's generated config defaults.
        firstRun: !this.hadPriorState && !this.foreignStateDetected,
        // Copied/restored state: the retained baselines have never been checked against THIS disk,
        // so the first offline scan must restore what it can't find rather than tombstone it, and
        // the first cycle must ask before resolving collisions instead of union-merging the vault.
        adoptedForeignState: this.foreignStateDetected,
        deferConflicts: this.foreignStateDetected,
        // Re-case a note to a pulled case-only rename through Obsidian's own API so it works on mobile
        // (the raw adapter rejects a case-only rename there) and the new name shows without a reload.
        // Returns false for anything that isn't a note in the vault index (e.g. config files) so the
        // engine falls back to the storage adapter.
        // Write pulled notes through the Vault, not the adapter (§4.8): the adapter puts the bytes
        // on disk but tells Obsidian nothing, so a note open in an editor keeps showing its stale
        // buffer — and Obsidian later saves that buffer back over the pulled content, which the
        // engine then publishes as a "local edit" and every device rolls back. `modifyBinary` makes
        // the open view follow the file. Config-dir paths aren't in the index → false → adapter.
        writeFile: async (path, data, mtimeMs) => {
          const file = this.app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile)) return false;
          const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
          await this.app.vault.modifyBinary(file, buf as ArrayBuffer, { mtime: mtimeMs });
          return true;
        },
        renameFile: async (from, to, viaTmp) => {
          const file = this.app.vault.getAbstractFileByPath(from);
          if (!(file instanceof TFile)) return false; // not a note in the index → engine uses the adapter
          try {
            await this.app.fileManager.renameFile(file, to);
          } catch {
            // Case-only rename is a "target exists" fold-collision on mobile's case-insensitive
            // volume. Hop through a unique interim name — each step is a non-colliding rename, and
            // fileManager keeps the metadata cache + UI in sync so the new case shows without a reload.
            await this.app.fileManager.renameFile(file, viaTmp);
            await this.app.fileManager.renameFile(file, to);
          }
          return true;
        },
        // Safety net (§4.12): whatever sync is about to replace goes into Obsidian's File recovery
        // store first, so a bad remote overwrite is recoverable in-app even on a device that never
        // pushed those bytes (the journal only has what reached S3).
        onBeforeOverwrite: (path) => this.recoverySnapshot(path),
        // Announce our own revision so peers pull it now rather than at their next tick (§4.14).
        // Wrapped: the delta is already durable, so nothing about announcing it may throw here.
        onPublished: (rev) => {
          try {
            this.notifier?.publish(rev, this.settings.deviceId);
          } catch (err) {
            this.logger.warn(`notify: announce rev ${rev} failed: ${String(err)}`);
          }
        },
        // A cycle applied REMOTE changes — tighten the poll to catch follow-ups (§4.9a). Local
        // edits deliberately do NOT arm this: every cycle pushes the dirty set, so arming it from
        // our own writes made each poll re-push the file being typed, once per ACTIVE interval.
        onRemoteActivity: () => {
          this.lastActivityAt = Date.now();
        },
        onStateChanged: async (state) => {
          this.syncState = state;
          await this.persistState();
        },
      },
    );
    // First build of the session inherits the PREVIOUS RUN's snapshot; every later rebuild inherits
    // the live set from the engine it replaces (§4.4a).
    const carry = prior?.pendingWork() ?? this.pendingSeed;
    this.pendingSeed = null;
    if (carry && (carry.dirty.length || carry.renames.length)) this.engine.seedPending(carry);
  }

  private async startup(): Promise<void> {
    this.rebuildEngine();
    this.logger.info(`startup: device "${this.settings.deviceId}", ${this.app.vault.getName()}`);
    if (!this.engine) {
      new Notice("S3 Vault Sync: not configured (see settings)");
      return;
    }
    if (this.foreignStateDetected) {
      this.logger.info(`foreign state detected — new device "${this.settings.deviceId}", full resync`);
      new Notice(`S3 Vault Sync: new device "${this.settings.deviceId}" — running a full resync`);
    }
    if (this.settings.syncPaused) {
      new Notice("S3 Vault Sync is paused — resume it in settings when you're ready to sync.");
    }
    // Startup (§2.4, §4.4): pull from S3 FIRST so remote changes land in seconds. The offline scan is
    // NOT on the launch path anymore — on desktop it's armed 30 s later (below), on mobile it's manual
    // only — so nothing expensive stands between opening the app and seeing fresh notes / pushing a
    // quick edit. Pulling first is safe regardless: applyRemote re-hashes each local file, so an
    // offline edit that ALSO changed remotely still conflict-merges in the pull; only PURE-local
    // offline edits/deletes (invisible to the pull) wait for the deferred/manual scan.
    if (!this.settings.syncPaused) new Notice("S3 Vault Sync: syncing from cloud…");
    await this.runSync("startup-pull"); // fast: pull remote deltas, announce started/done
    // New device (§4.2a): the pull refused to resolve local↔remote collisions on its own. Ask BEFORE
    // anything else runs — the offline scan would later mark those same files dirty and push the
    // local copy over the cloud one, which is the decision we're trying not to make silently.
    if (this.engine.deferredConflicts().length && (await this.promptForeignState()) === "pause") {
      return; // paused by the answer; resuming from settings restarts polling and syncs
    }
    this.startPolling(); // poll loop live now — the app is responsive without waiting on the scan
    this.rebuildNotifier(); // and subscribe for peers' revisions, if push is configured (§4.14)
    // Offline catch-up (§2.4, §4.4) no longer rides the launch path. On mobile it's off entirely —
    // vault files are practically never edited outside the app, so a routine full-vault scan is pure
    // cost (use the "Scan for external changes" command for the rare exception). On desktop it's armed
    // to run 30 s after launch, off the reconcile lock, so it can't delay fresh pulls or edit pushes.
    if (this.foreignStateDetected) {
      // A copied/restored vault (§4.2) must still reconcile disk against the adopted baselines on ANY
      // platform: the scan's adopted-state guard restores tracked files this copy is missing rather
      // than tombstoning them. Run it now (off-lock, so still non-blocking) instead of deferring.
      void this.runOfflineScan("deferred");
    } else if (!Platform.isMobile) {
      this.scheduleOfflineScan();
    }
  }

  /** Arm the deferred desktop offline scan. Idempotent while pending; a manual scan (or resync)
   * cancels it via clearOfflineScan so the two can't both run. */
  private scheduleOfflineScan(delayMs = OFFLINE_SCAN_DELAY_MS): void {
    if (this.offlineScanTimer !== null) return;
    this.offlineScanTimer = window.setTimeout(() => {
      this.offlineScanTimer = null;
      void this.runOfflineScan("deferred");
    }, delayMs);
  }

  private clearOfflineScan(): void {
    if (this.offlineScanTimer !== null) {
      window.clearTimeout(this.offlineScanTimer);
      this.offlineScanTimer = null;
    }
  }

  /** Run the off-lock offline walk + its locked finalize. Skips when unconfigured or paused, and is
   * single-flighted so the deferred timer and a manual command can't overlap. */
  private async runOfflineScan(reason: "deferred" | "manual"): Promise<void> {
    this.clearOfflineScan(); // a manual run satisfies (and cancels) any pending deferred one
    const userAsked = reason === "manual";
    if (!this.engine) {
      if (userAsked) new Notice("S3 Vault Sync: not configured");
      return;
    }
    if (this.settings.syncPaused) {
      if (userAsked) new Notice("S3 Vault Sync is paused — resume it in settings to scan.");
      return;
    }
    if (this.offlineScanRunning) {
      // The desktop's deferred scan (or a previous press) is already walking. Say so rather than
      // returning in silence — the work IS happening, just not on this press.
      if (userAsked) new Notice("S3 Vault Sync: a vault scan is already running.");
      return;
    }
    this.offlineScanRunning = true;
    this.logger.info(`offline scan started (${reason})`);
    // The walk is minutes long on a big vault and shows nothing while it runs, so a command that
    // started one has to say so up front — otherwise it reads as a no-op that ate the keypress.
    if (userAsked) new Notice("S3 Vault Sync: scanning the vault for offline changes…");
    try {
      await this.engine.scanForOfflineChanges(
        userAsked ? { label: "vault scan", announce: true, force: true } : {},
      );
      this.logger.info("offline scan finished");
    } catch (err) {
      this.logger.error("offline scan failed", err);
      if (userAsked) new Notice(`S3 Vault Sync: scan failed — ${String(err)}`);
    } finally {
      this.offlineScanRunning = false;
    }
    void this.logger.uploadIfDirty();
  }

  /** Flush any debounced edit immediately (used when the app is backgrounded/closed). On mobile a
   * "quick edit then close" can happen well inside the 5 s push debounce; without this the edit — which
   * fires no vault event on the next launch and, with the scan off on mobile, has nothing to recover
   * it — would sit unsynced until a manual sync. Cancels the debounce and pushes now. Best-effort:
   * the OS may suspend before it lands, but the background window is normally enough for a small push. */
  private flushPendingPush(): void {
    if (!this.engine || this.settings.syncPaused) return;
    if (this.pushTimer) {
      window.clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.pushFirstEditAt = 0; // this flush covers the burst; the next edit starts a new one
    void this.runSync("background-flush");
  }

  /** Ask which side wins the collisions the first cycle on a new machine declined to resolve, then
   * carry out the answer (§4.2a). Resolves once the follow-up cycle has finished, so the caller can
   * safely start the offline scan afterwards. */
  private async promptForeignState(): Promise<ForeignStateChoice> {
    const engine = this.engine;
    if (!engine) return "merge";
    const paths = engine.deferredConflicts();
    this.logger.info(`new device: ${paths.length} deferred collision(s) — asking the user`);
    const choice = await new Promise<ForeignStateChoice>((resolve) => {
      new ForeignStateModal(this.app, paths, this.settings.deviceId, resolve).open();
    });
    this.logger.info(`new device: user chose "${choice}" for ${paths.length} collision(s)`);
    if (choice === "pause") {
      await this.setSyncPaused(true);
      return choice;
    }
    if (choice === "cloud") await engine.resolveDeferredFromCloud();
    else await engine.resolveDeferredByMerging();
    return choice;
  }

  /** (Re)arm the poll loop. A self-rescheduling timeout rather than a fixed `setInterval`, so every
   * tick re-picks the tier that fits the moment (§4.9a) — a `setInterval` would freeze whichever
   * cadence happened to be current when polling started. Idempotent: the pending tick is always
   * cleared first, so settings changes and resumes can call it freely. */
  startPolling(): void {
    if (this.pollTimer !== null) window.clearTimeout(this.pollTimer);
    this.pollTimer = null;
    // Fence any tick still awaiting its cycle: when it lands it must not arm a SECOND timer
    // alongside the one below. startPolling is called freely (settings saved, resume, focus), so
    // without this a device that re-armed during a slow cycle would end up with two poll loops.
    this.pollGen++;
    this.polling = true;
    this.lastPollTick = Date.now();
    this.armPoll();
  }

  private armPoll(): void {
    this.pollIntervalMs = this.pollDelayMs();
    const gen = this.pollGen;
    const armedAt = Date.now();
    this.pollTimer = window.setTimeout(() => {
      this.pollTimer = null;
      void this.pollTick(gen, armedAt);
    }, this.pollIntervalMs);
  }

  /** One poll tick — and, deliberately, the only place the poll loop re-arms.
   *
   * The tick AWAITS its cycle, so the gap between cycles is measured from the end of one to the
   * start of the next. The old loop re-armed on a fixed grid the instant it fired the (fire-and-
   * forget) cycle: fine while a cycle is quicker than the interval, pathological when it isn't. On
   * mobile a cycle costs 3-6 s and the ACTIVE tier is 5 s, so every tick landed on a busy engine,
   * queued, and ran the moment its predecessor finished. Observed 2026-09-01 on linux-stkv: 18
   * back-to-back cycles in 90 s, every one ↓0 ↑0, each announcing itself twice. And it fired on
   * every launch after a break by construction — the startup pull always pulls something, which is
   * exactly what arms the ACTIVE tier.
   *
   * The busy guard is deliberately narrow. Skipping is only sound when the running cycle started
   * AFTER this tick was armed, because then its pull already covers everything this tick could
   * have observed. A cycle that began EARLIER may have pulled before a revision that has since
   * landed, so the tick still requests one — coalescing into the engine's queue exactly as before —
   * rather than assume it was covered. Nothing is dropped either way: local edits sit in the dirty
   * set until push() drains it, and a remote change a skipped tick would have fetched is picked up
   * by the next one a tier interval later, the same bound polling has always given. */
  private async pollTick(gen: number, armedAt: number): Promise<void> {
    const now = Date.now();
    // A tick that is this late means the clock ran on while the WebView didn't: the device was
    // suspended. Its network stack comes back a beat after the JS does, so let it settle rather
    // than spend this cycle on a request that can't leave the device.
    const resumed = now - this.lastPollTick > this.pollIntervalMs * POLL_LATE_FACTOR;
    this.lastPollTick = now;
    try {
      const engine = this.engine;
      const busySince = engine?.busySince() ?? null;
      if (resumed) {
        this.scheduleResumeSync(); // has its own timer; don't hold the loop for the grace period
      } else if (engine && shouldSkipPoll(busySince, armedAt)) {
        await engine.idle();
      } else {
        await this.runSync("poll");
      }
    } finally {
      if (this.polling && gen === this.pollGen) this.armPoll();
    }
  }

  /** The delay this tick should use — tier choice lives in `poll-schedule.ts` (pure, tested). */
  private pollDelayMs(): number {
    return pollDelayMs({
      baseMs: Math.max(5, this.settings.pollIntervalSec) * 1000,
      hidden: document.visibilityState === "hidden",
      msSinceActivity: this.lastActivityAt ? Date.now() - this.lastActivityAt : Infinity,
      pushConnected: this.notifier?.connected() ?? false,
    });
  }

  // ------------------------------------------------- change notifications (§4.14)
  /** (Re)build the notifier from current settings. Torn down and recreated rather than mutated, so
   * changing the endpoint or credentials can't leave a socket signed with the old ones. */
  rebuildNotifier(): void {
    this.notifier?.stop();
    this.notifier = null;
    const s = this.settings;
    // Paused sync has nothing to react to (runSync no-ops), so don't hold a socket open for it.
    if (!s.pushNotifications || !s.iotEndpoint || !this.configured() || s.syncPaused) return;
    this.notifier = new ChangeNotifier(
      {
        endpoint: s.iotEndpoint,
        region: s.region,
        accessKeyId: s.accessKeyId,
        secretAccessKey: s.secretAccessKey,
        deviceId: s.deviceId,
        topic: revTopic(s.prefix),
      },
      {
        // A peer published `rev`. Run the ordinary cycle — it coalesces into the engine's
        // single-flight queue like any other trigger, and re-reads the journal itself, so a
        // notification for a revision we already have costs one LIST and nothing else.
        onRev: (rev, by) => {
          this.logger.info(`notify: rev ${rev} from ${by}`);
          this.lastActivityAt = Date.now();
          void this.runSync("notified");
        },
        log: (level, msg) => this.logger.log(level, msg),
      },
    );
    this.notifier.start();
  }

  /** The user just came back to this device (desktop window focus, or the app returning to the
   * foreground). Desktop app-switching raises `focus` without ever touching `visibilityState`, so
   * the tick alone can leave a just-focused window a full interval stale — sync now instead. A gap
   * long enough to look like a suspend goes through the resume path's grace period instead, since
   * the network is usually not up yet. */
  private onReturnToDevice(): void {
    if (!this.polling) return;
    const now = Date.now();
    if (now - this.lastPollTick < FOCUS_SYNC_MIN_GAP_MS) return;
    const resumed = now - this.lastPollTick > this.pollIntervalMs * POLL_LATE_FACTOR;
    this.lastPollTick = now;
    if (resumed) this.scheduleResumeSync();
    else void this.runSync("focus");
    this.startPolling(); // re-arm: the foreground tier is likely shorter than the pending tick
  }

  /** Arm the one catch-up cycle that follows a resume. Idempotent while pending, so the drift check
   * and the visibilitychange handler firing for the same wake-up produce a single sync. */
  private scheduleResumeSync(): void {
    if (this.resumeTimer !== null) return;
    this.resumeTimer = window.setTimeout(() => {
      this.resumeTimer = null;
      this.lastPollTick = Date.now();
      void this.runSync("poll");
    }, RESUME_GRACE_MS);
  }

  private schedulePush(): void {
    const now = Date.now();
    // NB: deliberately does NOT arm the ACTIVE poll tier (§4.9a) — every cycle pushes the dirty
    // set, so a local edit doing so made each poll re-push the file being typed. Remote arrivals
    // arm it (`onRemoteActivity`); flushing local edits is this debounce's job.
    //
    // Anchor the max-wait on the first edit of this burst, so continuous typing can't keep
    // restarting the debounce forever and strand the whole session unsynced (§4.4).
    if (this.pushFirstEditAt === 0) this.pushFirstEditAt = now;
    if (this.pushTimer) window.clearTimeout(this.pushTimer);
    this.pushTimer = window.setTimeout(() => {
      this.pushTimer = null;
      this.pushFirstEditAt = 0;
      void this.runSync("debounced-edit");
    }, pushDelayMs(now - this.pushFirstEditAt));
  }

  private syncFailures = 0;
  private async runSync(reason: string): Promise<void> {
    if (!this.engine) return;
    if (this.settings.syncPaused) {
      // Held off by the user. Automatic triggers stay silent; a manual "Sync now" tells them why
      // nothing happened. Dirty tracking keeps running, so edits flush on resume.
      if (reason === "manual") new Notice("S3 Vault Sync is paused — resume it in settings to sync.");
      return;
    }
    // The engine serializes the cycle and runs the pre-scan inside its lock. Startup is split into
    // two cycles: "startup-pull" is a bare remote pull (no scan) so cloud changes land fast, then
    // "startup-scan" does the full offline catch-up (which also walks the config dir) in the
    // background. poll/manual do the cheap config rescan; "debounced-edit" fires after every keystroke
    // burst, so it skips the config walk entirely. Both startup phases and "manual" announce
    // (started/done) so the log shows the cycle even when it transferred nothing.
    const opts =
      reason === "startup-pull"
        ? { label: "startup (cloud pull)", announce: true }
        : reason === "startup-scan"
          ? { scanOffline: true, label: "startup (offline scan)", announce: true }
          : reason === "manual"
            ? // force: the user asked for this cycle, so it reports start/finish (and any conflict
              // or queued-behind notice) whether or not verbose mode is on.
              { scanConfig: true, label: "manual sync", announce: true, force: true }
            : reason === "notified"
              ? // A peer announced a revision (§4.14): pull it, but skip the config walk — this is
                // a targeted "catch up now", and the poll still does the periodic scan.
                { label: "notified" }
              : reason === "poll" || reason === "focus"
                ? { scanConfig: true, label: reason === "focus" ? "return to device" : "poll" }
              : reason === "background-flush"
                ? // app backgrounded/closed: push the pending edit, don't scan (§4.4)
                  { label: "background flush" }
                : { label: "edit save" };
    try {
      await this.engine.sync(opts);
      this.syncFailures = 0;
    } catch (err) {
      this.syncFailures += 1;
      // A cycle the user triggered always reports its outcome — silence after "Sync now" reads as
      // "nothing happened". Background cycles stay throttled, and a transient network failure (the
      // usual post-resume one, which the next cycle recovers from) is only worth a WARN and a Notice
      // once it has actually persisted.
      const userInitiated = reason === "manual" || reason.startsWith("startup");
      // An abandoned cycle belongs in the same bucket as a transient network failure: the engine has
      // already logged exactly what stalled, the lock is free again, and the very next cycle picks up
      // the work. Reporting it as a sync FAILURE on every background poll would be noise about
      // something already handled.
      const selfHealing = isTransientNetworkError(err) || err instanceof CycleAbandonedError;
      const quiet = !userInitiated && selfHealing;
      this.logger.log(quiet ? "warn" : "error", `${reason} failed: ${String(err)}`);
      const firstNotice = quiet ? TRANSIENT_QUIET_FAILURES : 1;
      if (userInitiated || this.syncFailures === firstNotice || this.syncFailures % 10 === 0) {
        new Notice(`S3 sync failed (${reason}) — will keep retrying. ${String(err)}`);
      }
      // dirty set is preserved; next poll retries (§2.6)
    }
    // The cycle either drained the pending set or requeued what it couldn't publish. Either way the
    // snapshot on disk is now stale, so refresh it (§4.4a). Cheap: savePending skips the write when
    // nothing actually changed, which is the common case for a no-op poll.
    this.schedulePendingSave();
    // Ship this device's log tail (no-op unless logging is on and there's new content).
    void this.logger.uploadIfDirty();
  }

  /** A local change arrived from a vault event. Two jobs: flush it soon (§4.4), and make sure the
   * mark itself survives an app kill (§4.4a).
   *
   * Creates, deletes and renames used to schedule neither — only `modify` armed the debounce — so a
   * new attachment or a plugin-authored note waited for the next *poll* instead of the 10 s push,
   * widening exactly the window in which a kill loses it. */
  private noteLocalChange(path: string): void {
    if (this.engine?.isExcluded(path)) return;
    this.schedulePush();
    this.schedulePendingSave();
  }

  private statePath(): string {
    return normalizePath(`${this.manifest.dir ?? ".obsidian/plugins/vault-s3-sync"}/state.json.gz`);
  }

  private logPath(): string {
    return normalizePath(`${this.manifest.dir ?? ".obsidian/plugins/vault-s3-sync"}/sync.log`);
  }

  // -------------------------------------------------- pending work (§4.4a)
  private pendingPath(): string {
    return normalizePath(`${this.manifest.dir ?? ".obsidian/plugins/vault-s3-sync"}/pending.json`);
  }

  /** Read the previous run's unpublished work, if any. Tolerant by design: anything unreadable or
   * unrecognised is ignored rather than thrown, because this file is a recovery HINT — losing it
   * costs the same as not having had it, and failing startup over it would cost far more. */
  private async loadPending(): Promise<PendingWork | null> {
    const path = this.pendingPath();
    try {
      if (!(await this.app.vault.adapter.exists(path))) return null;
      const raw = JSON.parse(await this.app.vault.adapter.read(path)) as PendingFile;
      if (raw?.v !== 1) return null;
      const dirty = (Array.isArray(raw.dirty) ? raw.dirty : []).filter((p) => typeof p === "string");
      const renames = (Array.isArray(raw.renames) ? raw.renames : []).filter(
        (r): r is [string, string] =>
          Array.isArray(r) && r.length === 2 && typeof r[0] === "string" && typeof r[1] === "string",
      );
      if (dirty.length || renames.length) {
        this.logger.info(
          `pending: recovered ${dirty.length} unsynced path(s), ${renames.length} rename(s) from the previous run`,
        );
      }
      // Remember what is already on disk so an unchanged set doesn't provoke a rewrite of it.
      this.pendingSaved = JSON.stringify({ v: 1, dirty, renames } satisfies PendingFile);
      return { dirty, renames };
    } catch (err) {
      this.logger.error("pending work file unreadable — ignoring it", err);
      return null;
    }
  }

  /** Arm the debounced snapshot write. Leading-edge scheduling (an armed timer is left alone), so a
   * burst of vault events costs one write PENDING_SAVE_DEBOUNCE_MS later rather than one each. */
  private schedulePendingSave(): void {
    if (this.pendingSaveTimer !== null) return;
    this.pendingSaveTimer = window.setTimeout(() => {
      this.pendingSaveTimer = null;
      void this.savePending();
    }, PENDING_SAVE_DEBOUNCE_MS);
  }

  /** Write (or clear) the pending-work snapshot now, cancelling any armed debounce.
   *
   * Best-effort throughout: a failed write is logged and dropped. This file only ever makes recovery
   * MORE likely, so it must never be able to fail a sync or a teardown. */
  private async savePending(): Promise<void> {
    if (this.pendingSaveTimer !== null) {
      window.clearTimeout(this.pendingSaveTimer);
      this.pendingSaveTimer = null;
    }
    const engine = this.engine;
    if (!engine) return;
    const work = engine.pendingWork();
    if (work.dirty.length > PENDING_MAX) {
      this.logger.warn(
        `pending: ${work.dirty.length} paths pending — persisting the first ${PENDING_MAX}`,
      );
      work.dirty = work.dirty.slice(0, PENDING_MAX);
    }
    const empty = work.dirty.length === 0 && work.renames.length === 0;
    const payload: PendingFile = { v: 1, dirty: work.dirty, renames: work.renames };
    const body = empty ? "" : JSON.stringify(payload);
    if (body === this.pendingSaved) return; // unchanged since the last write — the no-op poll case
    const path = this.pendingPath();
    try {
      if (empty) {
        if (await this.app.vault.adapter.exists(path)) await this.app.vault.adapter.remove(path);
      } else {
        await this.app.vault.adapter.write(path, body);
      }
      this.pendingSaved = body;
    } catch (err) {
      this.logger.warn(`pending: could not persist unsynced work — ${String(err)}`);
    }
  }

  /** Load per-device sync state from its gzipped file; migrate an older embedded state once. */
  private async loadState(legacy?: SyncState): Promise<SyncState> {
    const path = this.statePath();
    try {
      if (await this.app.vault.adapter.exists(path)) {
        const buf = new Uint8Array(await this.app.vault.adapter.readBinary(path));
        this.hadPriorState = true;
        return deserializeState(decodeJsonGz<CompactState>(buf));
      }
    } catch (err) {
      this.logger.error("state file unreadable — starting fresh (a resync will rebuild it)", err);
    }
    if (legacy && (legacy.lastSyncedRev || Object.keys(legacy.files ?? {}).length)) {
      await this.writeStateFile(legacy); // one-time migration out of data.json
      this.hadPriorState = true;
      return legacy;
    }
    return { lastSyncedRev: 0, files: {} };
  }

  private async writeStateFile(state: SyncState): Promise<void> {
    const bytes = encodeJsonGz(serializeState(state));
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    await this.app.vault.adapter.writeBinary(this.statePath(), ab);
  }

  /** data.json now holds ONLY settings — small and safe to copy between devices. */
  async persistSettings(): Promise<void> {
    await this.saveData({ settings: this.settings } satisfies PersistedData);
  }

  /** The heavy per-file state lives in its own gzipped file, written only when it changed. */
  async persistState(): Promise<void> {
    await this.writeStateFile(this.syncState);
  }
}

class S3SyncSettingTab extends PluginSettingTab {
  constructor(private plugin: S3SyncPlugin) {
    super(plugin.app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const save = async () => {
      await this.plugin.persistSettings();
      this.plugin.rebuildEngine();
      this.plugin.startPolling();
      // Credentials, region, prefix and the endpoint all feed the notification socket — rebuild it
      // so a changed setting can't leave a connection signed with the previous one (§4.14).
      this.plugin.rebuildNotifier();
    };

    new Setting(containerEl)
      .setName("Pause sync")
      .setDesc(
        "Hold off all syncing — e.g. until you've finished enabling and configuring plugins on a " +
          "new device, or to stop temporarily. Edits are still tracked and flush when you resume.",
      )
      .addToggle((t) =>
        t.setValue(s.syncPaused).onChange((v) => void this.plugin.setSyncPaused(v)));

    new Setting(containerEl).setName("Bucket").addText((t) =>
      t.setValue(s.bucket).onChange(async (v) => { s.bucket = v.trim(); await save(); }));
    new Setting(containerEl).setName("Region").addText((t) =>
      t.setValue(s.region).onChange(async (v) => { s.region = v.trim(); await save(); }));
    new Setting(containerEl).setName("Access key ID").addText((t) =>
      t.setValue(s.accessKeyId).onChange(async (v) => { s.accessKeyId = v.trim(); await save(); }));
    new Setting(containerEl)
      .setName("Secret access key")
      .setDesc("Stored in plugin data on this device.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.secretAccessKey).onChange(async (v) => { s.secretAccessKey = v.trim(); await save(); });
      });
    new Setting(containerEl).setName("Key prefix").setDesc('Optional, e.g. "vault/"').addText((t) =>
      t.setValue(s.prefix).onChange(async (v) => { s.prefix = v.trim(); await save(); }));
    new Setting(containerEl)
      .setName("Poll interval (seconds)")
      .setDesc(
        "Default 15. One cheap LIST per interval — and a baseline, not a fixed rate: the plugin " +
          "polls every 5 s for two minutes after any change, backs off to a minute while this " +
          "window is in the background, and syncs immediately when you return to it.",
      )
      .addText((t) =>
        t.setValue(String(s.pollIntervalSec)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 5) { s.pollIntervalSec = n; await save(); }
        }));
    new Setting(containerEl)
      .setName("Instant sync (push notifications)")
      .setDesc(
        "Subscribe to an AWS IoT Core topic so changes from other devices arrive in under a " +
          "second instead of at the next poll. Needs the IoT endpoint below and the matching IAM " +
          "permissions. Polling continues either way — a missed notification only costs latency.",
      )
      .addToggle((t) =>
        t.setValue(s.pushNotifications).onChange(async (v) => {
          s.pushNotifications = v;
          await save();
        }));
    new Setting(containerEl)
      .setName("IoT endpoint")
      .setDesc("aws iot describe-endpoint --endpoint-type iot:Data-ATS")
      .addText((t) =>
        t
          .setPlaceholder("xxxxxxxx-ats.iot.<region>.amazonaws.com")
          .setValue(s.iotEndpoint)
          .onChange(async (v) => {
            s.iotEndpoint = v.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
            await save();
          }));
    new Setting(containerEl)
      .setName("Cloud-only folders (unloaded)")
      .setDesc(
        "Folders whose files stay in the cloud and are not downloaded to this device — keeps a " +
          "phone's vault small and fast. Notes you create or edit there still sync. Manage them " +
          "from a folder's right-click menu, or here.",
      )
      .addButton((b) =>
        b.setButtonText("Manage…").onClick(() => new UnloadManageModal(this.plugin.unloadHost()).open()));
    for (const rule of parseUnloadRules(s.unloadRules)) {
      new Setting(containerEl)
        .setClass("vault-s3-unload-rule")
        .setName(`${rule.keep ? "keep " : "☁ "}${rule.folder}`)
        .addExtraButton((b) =>
          b
            .setIcon("lucide-x")
            .setTooltip(rule.keep ? "Remove this exception" : "Load back onto this device")
            .onClick(async () => {
              // Drop exactly this rule's line(s); every other rule keeps its place and meaning.
              const lines = s.unloadRules.filter((l) => {
                const [r] = parseUnloadRules([l]);
                return !r || r.folder !== rule.folder || r.keep !== rule.keep;
              });
              await this.plugin.applyUnloadRules(lines, { evict: rule.keep, fetch: !rule.keep });
              this.display();
            }));
    }
    new Setting(containerEl)
      .setName("Local-only folders (excluded)")
      .setDesc(
        "One per line. Not synced in either direction while listed: files here stay on this " +
          "device only. Removing a folder from the list downloads its cloud files and uploads what " +
          "was created here meanwhile. Applied when you leave the field.",
      )
      .addTextArea((t) => {
        t.setValue(s.excludedFolders.join("\n"));
        // Commit on blur, not per keystroke: every intermediate spelling would otherwise be applied
        // (and a removed entry now triggers a download of that folder).
        t.inputEl.addEventListener("blur", async () => {
          const next = t.getValue().split("\n").map((x) => x.trim()).filter(Boolean);
          const removed = s.excludedFolders.filter((f) => !next.includes(f));
          if (next.join("\n") === s.excludedFolders.join("\n")) return;
          s.excludedFolders = next;
          await save();
          // Re-enabled folders: their remote files are older than the cursor, so no ordinary pull
          // will bring them — run the scoped catch-up, and publish what was created locally (§12).
          if (removed.length) void this.plugin.reenableFolders(removed);
        });
      });
    new Setting(containerEl)
      .setName("Max download size (MB)")
      .setDesc(
        "Per-device. Files larger than this stay in the cloud and aren't downloaded here — keeps " +
          "mobile vaults small. Uploads are never limited. 0 = no limit (download everything).",
      )
      .addText((t) =>
        t.setValue(String(s.maxDownloadMB)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 0) { s.maxDownloadMB = n; await save(); }
        }));
    new Setting(containerEl)
      .setName("Device ID")
      .setDesc("Writer identity for echo suppression. Auto-generated per device; change only if you must.")
      .addText((t) => t.setValue(s.deviceId).onChange(async (v) => { s.deviceId = v.trim(); await save(); }));
    new Setting(containerEl)
      .setName("Verbose notifications")
      .setDesc("Show a notice after each sync cycle that transferred files (conflicts always notify).")
      .addToggle((t) => t.setValue(s.verbose).onChange(async (v) => { s.verbose = v; await save(); }));
    new Setting(containerEl)
      .setName("Deleted files")
      .setDesc(
        "Bring back files deleted on any device: preview, then restore at the original path. " +
          "A note comes back with the deleted files it links to.",
      )
      .addButton((b) => b.setButtonText("Deleted files…").onClick(() => this.plugin.openDeletedFiles()));
    new Setting(containerEl)
      .setName("Resync everything")
      .setDesc("Forget the local cursor and reconcile the whole vault against S3 (union-merges overlaps, nothing lost). Use after moving devices or if state looks wrong.")
      .addButton((b) =>
        b.setButtonText("Resync").setWarning().onClick(() => void this.plugin.resyncEverything()));
    new Setting(containerEl)
      .setName("Set up a new device")
      .setDesc(
        "Export a zip: an empty vault with this plugin preconfigured (defaults, 10 MB download cap, " +
          "no local state, sync paused). On the new device open it as a vault and turn on community " +
          "plugins; enable/configure your plugins, then resume sync (settings toggle) to pull the " +
          "vault. Works on mobile too (share sheet). Contains your secret key — share privately.",
      )
      .addButton((b) =>
        b.setButtonText("Export setup vault").setCta().onClick(() => void this.plugin.exportStarterVault()));

    this.renderMcpSection(containerEl, s, save);
    this.renderLogsSection(containerEl, s, save);
  }

  /**
   * "AI assistants (MCP)" section: what this vault's remote MCP server is, whether it answers from
   * this device, and a copy-ready config for every supported client.
   *
   * The endpoint is not configured here — it is read from `mcp.json`, published to the vault prefix
   * by `scripts/install/05-create-mcp-server.sh`, so installing the server on one machine makes it
   * discoverable on every device. Only the bearer token is per-device (it lives in data.json, which
   * never syncs), which is why it is the one field this section writes.
   */
  private renderMcpSection(
    containerEl: HTMLElement,
    s: Settings,
    save: () => Promise<void>,
  ): void {
    containerEl.createEl("h3", { text: "AI assistants (MCP)" });
    const intro = containerEl.createEl("p", {
      text:
        "Let Claude, ChatGPT or Gemini read and write this vault over the internet through its " +
        "MCP server. Setup guide: MCP.md in the vault-sync repo.",
    });
    Object.assign(intro.style, { opacity: "0.75", marginTop: "0" });

    const body = containerEl.createDiv();
    let conn: McpConnection | null = null;
    let status = "Looking for an MCP server…";
    let showToken = false;

    const copy = async (text: string, what: string): Promise<void> => {
      try {
        await navigator.clipboard.writeText(text);
        new Notice(`${what} copied to clipboard.`);
      } catch {
        new Notice("Couldn't copy — select the text and copy manually.");
      }
    };

    /** Hide the secret in what is rendered on screen; the Copy button still copies the real thing. */
    const mask = (text: string): string =>
      showToken || !s.mcpToken ? text : text.split(s.mcpToken).join("••••••••••••");

    const render = (): void => {
      body.empty();

      const statusEl = body.createEl("p", { text: status });
      Object.assign(statusEl.style, { margin: "0 0 0.75em" });

      if (!conn) {
        new Setting(body)
          .setName("Check again")
          .setDesc(
            this.plugin.configured()
              ? "No mcp.json found at this vault's prefix. Install the server with " +
                "scripts/install/05-create-mcp-server.sh --vault <name>, then check again."
              : "Set the bucket and access keys above first.",
          )
          .addButton((b) => b.setButtonText("Check again").onClick(() => void load(true)));
        return;
      }

      const facts: [string, string][] = [
        ["Endpoint", conn.endpoint],
        ...(conn.vault ? ([["Vault", conn.vault]] as [string, string][]) : []),
        ...(conn.region ? ([["Region", conn.region]] as [string, string][]) : []),
        ...(conn.authModes?.length ? ([["Auth", conn.authModes.join(", ")]] as [string, string][]) : []),
        ...(conn.tools?.length ? ([["Tools", conn.tools.join(", ")]] as [string, string][]) : []),
        ...(conn.updatedAt ? ([["Installed", conn.updatedAt]] as [string, string][]) : []),
      ];
      const factList = body.createEl("ul");
      Object.assign(factList.style, { margin: "0 0 1em", paddingLeft: "1.2em", fontSize: "13px" });
      for (const [label, value] of facts) {
        const li = factList.createEl("li");
        li.createEl("strong", { text: `${label}: ` });
        const v = li.createSpan({ text: value });
        v.style.fontFamily = "monospace";
      }

      new Setting(body)
        .setName("Bearer token")
        .setDesc(
          "This device only — stored in the plugin's data.json, which never syncs. Find it in " +
            "scripts/install/.secrets/mcp-<user>-<vault>.json on the machine that ran the installer.",
        )
        .addText((t) => {
          t.inputEl.type = "password";
          t.setPlaceholder(TOKEN_PLACEHOLDER).setValue(s.mcpToken).onChange(async (v) => {
            s.mcpToken = v.trim();
            await save();
          });
        });

      new Setting(body)
        .addButton((b) =>
          b.setButtonText("Test connection").setCta().onClick(async () => {
            status = "Testing…";
            render();
            await probe();
          }))
        .addButton((b) =>
          b.setButtonText(showToken ? "Hide token" : "Show token").onClick(() => {
            showToken = !showToken;
            render();
          }))
        .addButton((b) => b.setButtonText("Refresh").onClick(() => void load(true)));

      for (const cfg of clientConfigs(conn, s.mcpToken)) {
        new Setting(body)
          .setName(cfg.client)
          .setDesc(cfg.hint + (cfg.containsSecret ? " Copy puts the real token on your clipboard." : ""))
          .addButton((b) => b.setButtonText("Copy").onClick(() => void copy(cfg.text, cfg.client)));
        const pre = body.createEl("pre", { text: mask(cfg.text) });
        Object.assign(pre.style, {
          margin: "0 0 1em",
          padding: "0.6em",
          fontSize: "12px",
          whiteSpace: "pre-wrap",
          wordBreak: "break-all",
          background: "var(--background-secondary)",
          borderRadius: "4px",
        });
      }
    };

    const probe = async (): Promise<void> => {
      if (!conn) return;
      const result = await probeMcp(conn.endpoint, s.mcpToken, obsidianFetch);
      status = result.detail;
      render();
    };

    const load = async (withProbe: boolean): Promise<void> => {
      const storage = this.plugin.createStorage();
      if (!storage) {
        status = "Vault not configured — no S3 credentials to read the MCP settings with.";
        conn = null;
        render();
        return;
      }
      try {
        conn = await readMcpConnection(storage);
      } catch (err) {
        conn = null;
        status = `Couldn't read mcp.json: ${err instanceof Error ? err.message : String(err)}`;
        render();
        return;
      }
      status = conn ? "Found an MCP server for this vault." : "No MCP server installed for this vault.";
      render();
      if (conn && withProbe) await probe();
    };

    render();
    void load(true);
  }

  /** "Logs" section: on/off toggle, a per-device picker (this device + everything shipped to S3),
   * a read-only viewer (newest line first), and refresh / copy / clear actions. */
  private renderLogsSection(
    containerEl: HTMLElement,
    s: Settings,
    save: () => Promise<void>,
  ): void {
    const { logger } = this.plugin;
    containerEl.createEl("h3", { text: "Logs" });

    new Setting(containerEl)
      .setName("Enable logging")
      .setDesc(
        "Write a persistent log to disk and ship this device's recent activity to S3 so it's " +
          "readable from any device below. Off by default. Log lines include note paths (never " +
          "credentials) and are stored in your bucket.",
      )
      .addToggle((t) =>
        t.setValue(s.loggingEnabled).onChange(async (v) => {
          s.loggingEnabled = v;
          await save();
        }));

    // "" selects this device (read fresh from disk); any other value is a remote deviceId.
    let selected = "";
    const viewer = containerEl.createEl("textarea", { cls: "s3-sync-log-viewer" });
    viewer.readOnly = true;
    Object.assign(viewer.style, {
      width: "100%",
      height: "16em",
      fontFamily: "monospace",
      fontSize: "12px",
      whiteSpace: "pre",
      overflow: "auto",
    });

    // Newest first: the on-disk file is chronological (append order); the viewer reverses it.
    const newestFirst = (text: string): string =>
      text.split("\n").filter((l) => l.length > 0).reverse().join("\n");

    const loadView = async (): Promise<void> => {
      viewer.value = "Loading…";
      const text = selected === "" ? await logger.tail() : await logger.readRemote(selected);
      viewer.value = newestFirst(text) || "(empty)";
      viewer.scrollTop = 0;
    };

    const picker = new Setting(containerEl).setName("Show log from");
    const rebuildPicker = async (): Promise<void> => {
      const devices = await logger.listRemoteDevices();
      picker.clear();
      picker.addDropdown((d) => {
        d.addOption("", `This device (${s.deviceId})`);
        for (const { deviceId } of devices) {
          if (deviceId === s.deviceId) continue; // already covered by "This device"
          d.addOption(deviceId, deviceId);
        }
        d.setValue(selected).onChange((v) => {
          selected = v;
          void loadView();
        });
      });
    };

    new Setting(containerEl)
      .addButton((b) =>
        b.setButtonText("Refresh").onClick(async () => {
          await logger.flush();
          await rebuildPicker();
          await loadView();
        }))
      .addButton((b) =>
        b.setButtonText("Copy").onClick(async () => {
          try {
            await navigator.clipboard.writeText(viewer.value);
            new Notice("Log copied to clipboard.");
          } catch {
            new Notice("Couldn't copy — select the text and copy manually.");
          }
        }))
      .addButton((b) =>
        b.setButtonText("Clear logs").setWarning().onClick(async () => {
          await logger.clear();
          selected = "";
          await rebuildPicker();
          await loadView();
          new Notice("Logs cleared on this device.");
        }));

    void rebuildPicker();
    void loadView();
  }
}
