import { App, Modal, Notice, Platform, Setting } from "obsidian";
import { DeleteEvent, StoredVersion, basenameOf, deletedTime } from "@vault-sync/core";
import { formatBytes, formatWhen, renderPlain } from "./history-modal";
import {
  PlaceholderInfo,
  RestoreRequest,
  UndeleteListing,
  UndeleteRow,
  Undeleter,
  VersionList,
  describeReport,
} from "./undelete";

/** Bytes above this get metadata only — no preview (same cap as version history, §4.12). */
const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
/** Default list window (decision §13.2); older events behind "Show older". */
const WINDOW_DAYS = 90;
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  avif: "image/avif",
};

export interface UndeleteModalOptions {
  undeleter: Undeleter;
  /** start filtered to this folder (from the folder menu) */
  folder?: string;
  /** "this device" for our own id, a readable name for git-sync */
  deviceLabel: (by: string) => string;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

/** Per-row choices the user makes in the detail pane. */
interface Selection {
  row: UndeleteRow;
  event: DeleteEvent<UndeleteRow>;
  versions?: VersionList;
  version?: StoredVersion;
  text?: string | null;
  /** blob URL of an image preview */
  image?: string;
  linked: { row: UndeleteRow; checked: boolean }[];
  placeholders: { info: PlaceholderInfo; remove: boolean; merge: boolean }[];
}

/**
 * Deleted files (Undelete Design.md §6): every file whose latest cloud state is "deleted", grouped
 * into delete events, with a preview and restore. Same markup as `VersionHistoryModal` (§4.12):
 * Obsidian's own classes, `mod-sidebar-layout` off-phone only, one pane at a time on a phone.
 */
export class UndeleteModal extends Modal {
  private listing: UndeleteListing | null = null;
  private filter = "";
  private folder: string;
  private showOlder = false;
  private collapsed = new Set<string>();
  private sel: Selection | null = null;
  private blobUrls: string[] = [];
  private busy = false;

  private readonly phone = Platform.isPhone;
  private sidebarEl!: HTMLElement;
  private controlsEl!: HTMLElement;
  private listEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private headerEl!: HTMLElement;
  private bodyEl!: HTMLElement;
  private buttonsEl!: HTMLElement;

  constructor(app: App, private opts: UndeleteModalOptions) {
    super(app);
    this.folder = (opts.folder ?? "").replace(/\/+$/, "");
  }

  onOpen(): void {
    this.titleEl.setText(this.folder ? `Deleted files — ${this.folder}` : "Deleted files");
    if (!this.phone) this.modalEl.addClass("mod-sidebar-layout");

    this.sidebarEl = this.contentEl.createDiv("modal-sidebar mod-history");
    const inner = this.sidebarEl.createDiv("modal-sidebar-inner");
    this.controlsEl = inner.createDiv("s3sync-undelete-controls");
    this.listEl = inner.createDiv("modal-sidebar-list");

    this.detailEl = this.contentEl.createDiv(this.phone ? "s3sync-history-detail" : "sync-history-content-container");
    this.headerEl = this.detailEl.createDiv("s3sync-history-header u-small u-muted");
    this.bodyEl = this.detailEl.createDiv(this.phone ? "s3sync-history-body diff-view" : "sync-history-preview diff-view");
    this.buttonsEl = this.detailEl.createDiv("modal-button-container s3sync-undelete-actions");
    if (this.phone) this.showPane("list");
    else this.headerEl.setText("Select a deleted file to preview and restore it.");

    this.listEl.createDiv({ cls: "u-muted u-small", text: "Reading the cloud state…" });
    void this.load();
  }

  onClose(): void {
    for (const u of this.blobUrls) URL.revokeObjectURL(u);
    this.blobUrls = [];
    this.contentEl.empty();
  }

  private async load(): Promise<void> {
    try {
      this.listing = await this.opts.undeleter.load();
    } catch (err) {
      this.opts.log("error", `deleted files: listing failed: ${String(err)}`);
      this.listEl.empty();
      this.listEl.createDiv({ cls: "u-muted u-small", text: `Couldn't reach the cloud: ${String(err)}` });
      return;
    }
    this.renderControls();
    this.renderList();
  }

  // ------------------------------------------------------------------ list

  private renderControls(): void {
    this.controlsEl.empty();
    const row = this.controlsEl.createDiv("s3sync-undelete-filter");
    const search = row.createEl("input", { type: "search", placeholder: "Search path…", cls: "s3sync-undelete-search" });
    search.value = this.filter;
    search.addEventListener("input", () => {
      this.filter = search.value;
      this.renderList();
    });

    const folders = new Set<string>();
    for (const ev of this.listing?.events ?? []) {
      for (const f of ev.files) if (f.path.includes("/")) folders.add(f.path.split("/")[0]);
    }
    if (this.folder) folders.add(this.folder);
    const select = row.createEl("select", { cls: "dropdown" });
    select.createEl("option", { text: "All folders", value: "" });
    for (const f of [...folders].sort()) select.createEl("option", { text: f, value: f });
    select.value = this.folder;
    select.addEventListener("change", () => {
      this.folder = select.value;
      this.titleEl.setText(this.folder ? `Deleted files — ${this.folder}` : "Deleted files");
      this.renderList();
    });
  }

  private visibleEvents(): { events: DeleteEvent<UndeleteRow>[]; hidden: number } {
    const cutoff = Date.now() - WINDOW_DAYS * 24 * 3600 * 1000;
    const needle = this.filter.trim().toLowerCase();
    const inFolder = (p: string) => !this.folder || p === this.folder || p.startsWith(`${this.folder}/`);
    let hidden = 0;
    const events: DeleteEvent<UndeleteRow>[] = [];
    for (const ev of this.listing?.events ?? []) {
      const files = ev.files.filter((f) => inFolder(f.path) && (!needle || f.path.toLowerCase().includes(needle)));
      if (files.length === 0) continue;
      const t = deletedTime(ev);
      if (!this.showOlder && (t === undefined || t < cutoff)) {
        hidden += 1;
        continue;
      }
      events.push({ ...ev, files });
    }
    return { events, hidden };
  }

  private renderList(): void {
    this.listEl.empty();
    const { events, hidden } = this.visibleEvents();
    if (events.length === 0) {
      this.listEl.createDiv({
        cls: "u-muted u-small",
        text: hidden > 0 ? `No deleted files in the last ${WINDOW_DAYS} days.` : "No deleted files.",
      });
    }

    let lastDay = "";
    for (const ev of events) {
      const day = dayLabel(deletedTime(ev));
      if (day !== lastDay) {
        this.listEl.createDiv({ cls: "s3sync-undelete-day u-small u-muted", text: day });
        lastDay = day;
      }
      const open = !this.collapsed.has(ev.id);
      const head = this.listEl.createDiv("modal-sidebar-list-item tappable s3sync-undelete-event");
      const details = head.createDiv("modal-sidebar-list-item-details");
      const n = ev.files.length;
      details.createDiv({
        text: `${open ? "▾" : "▸"} ${timeLabel(ev)} · ${this.opts.deviceLabel(ev.by)} · ${n} file${n === 1 ? "" : "s"}`,
      });
      head.addEventListener("click", () => {
        if (open) this.collapsed.add(ev.id);
        else this.collapsed.delete(ev.id);
        this.renderList();
      });
      if (!open) continue;
      for (const f of ev.files) {
        const item = this.listEl.createDiv("modal-sidebar-list-item tappable s3sync-undelete-file");
        const d = item.createDiv("modal-sidebar-list-item-details");
        d.createDiv({ text: basenameOf(f.path) });
        const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "(vault root)";
        d.createDiv({ cls: "u-small u-muted", text: f.emptied ? `${dir} · emptied` : dir });
        if (this.sel && this.sel.row.path === f.path && this.sel.row.rev === f.rev) item.addClass("is-active");
        item.addEventListener("click", () => void this.select(f, ev));
      }
    }

    if (hidden > 0 && !this.showOlder) {
      const more = this.listEl.createDiv("modal-sidebar-list-item tappable");
      more.createDiv({ cls: "u-small", text: `Show older than ${WINDOW_DAYS} days (${hidden})` });
      more.addEventListener("click", () => {
        this.showOlder = true;
        this.renderList();
      });
    }
  }

  private showPane(which: "list" | "detail"): void {
    this.sidebarEl.classList.toggle("s3sync-hidden", which !== "list");
    this.detailEl.classList.toggle("s3sync-hidden", which !== "detail");
  }

  // ------------------------------------------------------------------ detail

  private async select(row: UndeleteRow, event: DeleteEvent<UndeleteRow>): Promise<void> {
    const full = this.listing?.events.find((e) => e.id === event.id) ?? event;
    const sel: Selection = { row, event: full, linked: [], placeholders: [] };
    this.sel = sel;
    this.renderList();
    if (this.phone) this.showPane("detail");
    this.headerEl.setText(row.path);
    this.bodyEl.empty();
    this.bodyEl.createDiv({ cls: "u-muted u-small", text: "Loading…" });
    this.buttonsEl.empty();

    const u = this.opts.undeleter;
    try {
      sel.versions = await u.versions(row.path);
      sel.version = sel.versions.restore;
      const [placeholders] = await Promise.all([u.placeholders(row), this.loadText(sel)]);
      if (this.sel !== sel) return; // another row was picked meanwhile
      sel.placeholders = placeholders
        .filter((p) => !(row.emptied && p.samePath))
        .map((info) => ({ info, remove: info.blank && !info.samePath && info.local, merge: false }));
      if (typeof sel.text === "string" && this.listing) {
        // decision §13.5: linked deleted files are ticked by default
        sel.linked = u.linkedDeleted(row.path, sel.text, this.listing).map((r) => ({ row: r, checked: true }));
      }
    } catch (err) {
      this.opts.log("error", `deleted files: reading ${row.path} failed: ${String(err)}`);
      this.bodyEl.empty();
      this.bodyEl.createDiv({ cls: "u-muted", text: `Couldn't read this file from the cloud: ${String(err)}` });
    }
    if (this.sel !== sel) return;
    this.renderHeader();
    this.renderBody();
    this.renderButtons();
  }

  private async loadText(sel: Selection): Promise<void> {
    const v = sel.version;
    if (!v || v.size > PREVIEW_MAX_BYTES) {
      sel.text = null;
      return;
    }
    const bytes = await this.opts.undeleter.content(sel.row.path, v);
    if (!bytes) {
      sel.text = null;
      return;
    }
    const ext = extOf(sel.row.path);
    if (IMAGE_TYPES[ext]) {
      const url = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: IMAGE_TYPES[ext] }));
      this.blobUrls.push(url);
      sel.text = undefined;
      sel.image = url;
      return;
    }
    sel.text = bytes.subarray(0, 8192).includes(0) ? null : new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }

  private renderHeader(): void {
    const sel = this.sel;
    if (!sel) return;
    this.headerEl.empty();
    const r = sel.row;
    this.headerEl.createDiv({ cls: "s3sync-undelete-path", text: r.path });
    const when = r.at ? formatWhen(new Date(r.at)) : r.before ? `before ${formatWhen(new Date(r.before))}` : "at an unknown time";
    this.headerEl.createDiv({
      text: r.emptied
        ? `Emptied ${when} on ${this.opts.deviceLabel(r.by)} — an empty note took its place`
        : `Deleted ${when} on ${this.opts.deviceLabel(r.by)}`,
    });
    const v = sel.version;
    if (v) {
      const at = Number.isNaN(v.at.getTime()) ? "" : `${formatWhen(v.at)} · `;
      this.headerEl.createDiv({ text: `Version to restore: ${at}${formatBytes(v.size)}` });
    } else {
      this.headerEl.createDiv({ text: "The content is no longer in the cloud — try the GitHub mirror or the backups." });
    }
    if (sel.versions && !sel.versions.canList) {
      this.headerEl.createDiv({
        text: "Older versions can't be listed: the S3 user may be missing s3:ListBucketVersions.",
      });
    }
  }

  private renderBody(): void {
    const sel = this.sel;
    this.bodyEl.empty();
    if (!sel) return;
    const image = sel.image;
    if (image) {
      this.bodyEl.createEl("img", { attr: { src: image, alt: basenameOf(sel.row.path) }, cls: "s3sync-undelete-image" });
      return;
    }
    if (typeof sel.text === "string") {
      renderPlain(this.bodyEl, sel.text);
      return;
    }
    if (sel.version) {
      this.bodyEl.createDiv({
        cls: "u-muted",
        text: `No preview (${formatBytes(sel.version.size)} — binary or over the ${formatBytes(PREVIEW_MAX_BYTES)} preview limit). Restore still works.`,
      });
    }
  }

  private renderButtons(): void {
    const sel = this.sel;
    this.buttonsEl.empty();
    if (!sel) return;

    if (this.phone) {
      new Setting(this.buttonsEl).addButton((b) =>
        b.setButtonText("← All deleted files").onClick(() => {
          this.sel = null;
          this.renderList();
          this.showPane("list");
        }));
    }

    const versions = sel.versions?.versions ?? [];
    if (versions.length > 1) {
      new Setting(this.buttonsEl)
        .setName("Version")
        .setDesc("The newest is the last content before the delete.")
        .addDropdown((d) => {
          for (const v of versions) {
            const label = `${Number.isNaN(v.at.getTime()) ? "current" : formatWhen(v.at)} · ${formatBytes(v.size)}`;
            d.addOption(v.versionId, label);
          }
          d.setValue(sel.version?.versionId ?? versions[0].versionId);
          d.onChange(async (id) => {
            sel.version = versions.find((v) => v.versionId === id);
            delete sel.image;
            await this.loadText(sel);
            if (this.sel !== sel) return;
            this.renderHeader();
            this.renderBody();
          });
        });
    }

    for (const l of sel.linked) {
      new Setting(this.buttonsEl)
        .setName(`Also restore ${basenameOf(l.row.path)}`)
        .setDesc(`Linked from this note, deleted too: ${l.row.path}`)
        .addToggle((t) => t.setValue(l.checked).onChange((v) => (l.checked = v)));
    }

    for (const p of sel.placeholders) this.renderPlaceholder(p);

    if (!sel.version) return;
    const size = sel.version.size > 1024 * 1024 ? ` (${formatBytes(sel.version.size)})` : "";
    const actions = new Setting(this.buttonsEl).addButton((b) =>
      b.setButtonText(`Restore${size}`).setCta().onClick(() => void this.restoreSelected()));
    const others = sel.event.files.length;
    if (others > 1) {
      actions.addButton((b) =>
        b.setButtonText(`Restore all ${others} in this event`).onClick(() => void this.restoreEvent()));
    }
  }

  private renderPlaceholder(p: Selection["placeholders"][number]): void {
    const sel = this.sel!;
    const where = p.info.path.includes("/") ? p.info.path : `${p.info.path} (vault root)`;
    if (p.info.blank && p.info.samePath) {
      new Setting(this.buttonsEl)
        .setName("An empty note holds this path")
        .setDesc("It was created after the delete. The restore writes over it — nothing is lost, it is empty.");
      return;
    }
    if (p.info.blank) {
      const s = new Setting(this.buttonsEl)
        .setName(`Remove the empty note ${where}`)
        .setDesc(
          p.info.local
            ? "It was created after the delete, most likely by clicking a link to the deleted note."
            : "It was created after the delete on another device and isn't on this one — remove it there.",
        );
      s.addToggle((t) => t.setValue(p.remove).setDisabled(!p.info.local).onChange((v) => (p.remove = v)));
      return;
    }
    // Case C: it has text. Never removed silently (decision §13.7: keep both by default).
    const s = new Setting(this.buttonsEl)
      .setName(`A note with this name was created after the delete: ${where}`)
      .setDesc(
        `It has text, so it is kept. Turn this on to move its text to the end of the restored note and remove it.` +
          (p.info.text ? ` It starts: “${p.info.text.trim().slice(0, 120)}${p.info.text.trim().length > 120 ? "…" : ""}”` : ""),
      );
    s.addToggle((t) =>
      t
        .setValue(p.merge)
        .setDisabled(!p.info.local)
        .onChange((v) => {
          // one placeholder's text at a time
          for (const other of sel.placeholders) other.merge = false;
          p.merge = v;
          this.renderButtons();
        }));
  }

  // ------------------------------------------------------------------ restore

  private async restoreSelected(): Promise<void> {
    const sel = this.sel;
    if (!sel || this.busy) return;
    const req: RestoreRequest = {
      files: [
        { path: sel.row.path, ...(sel.version ? { version: sel.version } : {}) },
        ...sel.linked.filter((l) => l.checked).map((l) => ({ path: l.row.path })),
      ],
      removePlaceholders: sel.placeholders
        .filter((p) => p.remove && p.info.blank && !p.info.samePath)
        .map((p) => ({ path: p.info.path, replacedBy: sel.row.path })),
    };
    const merge = sel.placeholders.find((p) => p.merge);
    if (merge) req.mergePlaceholder = { placeholder: merge.info.path, into: sel.row.path };
    await this.run(req);
  }

  /** Every file of the event at its default version; empty placeholders removed, ones with text kept. */
  private async restoreEvent(): Promise<void> {
    const sel = this.sel;
    if (!sel || this.busy) return;
    const u = this.opts.undeleter;
    const removePlaceholders: { path: string; replacedBy: string }[] = [];
    for (const f of sel.event.files) {
      for (const p of await u.placeholders(f)) {
        if (p.blank && !p.samePath && p.local) removePlaceholders.push({ path: p.path, replacedBy: f.path });
      }
    }
    await this.run({ files: sel.event.files.map((f) => ({ path: f.path })), removePlaceholders });
  }

  private async run(req: RestoreRequest): Promise<void> {
    this.busy = true;
    try {
      const report = await this.opts.undeleter.restore(req);
      new Notice(`S3 Vault Sync: ${describeReport(report)}.`, 10000);
      this.close();
    } catch (err) {
      this.opts.log("error", `undelete failed: ${String(err)}`);
      new Notice(`S3 Vault Sync: restore failed — ${String(err)}`);
    } finally {
      this.busy = false;
    }
  }
}

function extOf(path: string): string {
  const b = basenameOf(path);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(i + 1).toLowerCase() : "";
}

function dayLabel(t: number | undefined): string {
  if (t === undefined) return "Unknown date";
  const d = new Date(t);
  const today = new Date();
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOf(today) - startOf(d)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function timeLabel(ev: { at?: string; before?: string }): string {
  if (ev.at) return new Date(ev.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (ev.before) return `before ${new Date(ev.before).toLocaleDateString()}`;
  return "unknown time";
}
