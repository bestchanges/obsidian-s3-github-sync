import { App, FuzzySuggestModal, Modal, Setting } from "obsidian";
import { canonicalKey } from "@vault-sync/core";
import type { CloudEntry } from "./engine";
import { isFolderUnloaded, normalizeFolder, parseUnloadRules } from "./unload";

/** What the dialogs need from the plugin — kept narrow so this file has no dependency on main.ts. */
export interface UnloadHost {
  app: App;
  rules(): string[];
  cloudOnly(): Readonly<Record<string, CloudEntry>>;
  /** paths this device holds (tracked) */
  residentPaths(): string[];
  unloadFolder(folder: string): Promise<void>;
  loadFolder(folder: string): Promise<void>;
  /** re-run eviction for every unloaded folder (drops files that became resident again) */
  evictResident(): Promise<void>;
  /** replace the rule lines wholesale (the advanced editor) */
  applyRules(lines: string[]): Promise<void>;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Cloud-only count/size and resident count under one folder. */
export function folderStats(
  host: Pick<UnloadHost, "cloudOnly" | "residentPaths">,
  folder: string,
): { cloud: number; cloudBytes: number; resident: number } {
  const prefix = canonicalKey(normalizeFolder(folder)) + "/";
  let cloud = 0;
  let cloudBytes = 0;
  for (const [p, e] of Object.entries(host.cloudOnly())) {
    if (!canonicalKey(p).startsWith(prefix)) continue;
    cloud++;
    cloudBytes += e.size ?? 0;
  }
  const resident = host.residentPaths().filter((p) => canonicalKey(p).startsWith(prefix)).length;
  return { cloud, cloudBytes, resident };
}

/** Every folder the user could act on: folders on disk plus the folders of cloud-only files (which
 * may not exist on this device at all any more). */
export function knownFolders(app: App, cloud: Readonly<Record<string, CloudEntry>>): string[] {
  const out = new Set<string>();
  for (const f of app.vault.getAllLoadedFiles()) {
    if ("children" in f && f.path && f.path !== "/") out.add(f.path);
  }
  for (const p of Object.keys(cloud)) {
    const parts = p.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  const config = app.vault.configDir;
  return [...out].filter((f) => f !== config && !f.startsWith(config + "/")).sort();
}

/** Fuzzy folder picker. */
export class FolderPickModal extends FuzzySuggestModal<string> {
  constructor(app: App, private folders: string[], placeholder: string, private onPick: (f: string) => void) {
    super(app);
    this.setPlaceholder(placeholder);
  }
  getItems(): string[] {
    return this.folders;
  }
  getItemText(item: string): string {
    return item;
  }
  onChooseItem(item: string): void {
    this.onPick(item);
  }
}

/** Two-button confirmation. Resolves true only on the confirm button. */
export function confirmDialog(app: App, title: string, body: string[], cta: string): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const modal = new (class extends Modal {
      onOpen(): void {
        this.titleEl.setText(title);
        for (const line of body) this.contentEl.createEl("p", { text: line });
        new Setting(this.contentEl)
          .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
          .addButton((b) =>
            b.setButtonText(cta).setCta().onClick(() => {
              done = true;
              resolve(true);
              this.close();
            }));
      }
      onClose(): void {
        this.contentEl.empty();
        if (!done) resolve(false);
      }
    })(app);
    modal.open();
  });
}

/** "Cloud-only folders" — the management view (Unload Design.md §9). */
export class UnloadManageModal extends Modal {
  constructor(private host: UnloadHost) {
    super(host.app);
  }

  onOpen(): void {
    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText("Cloud-only folders on this device");
    contentEl.createEl("p", {
      cls: "setting-item-description",
      text:
        "Unloaded folders stay in the cloud: their files are not downloaded to this device. Notes " +
        "you create or edit there still sync. Applies to this device only.",
    });

    const rules = parseUnloadRules(this.host.rules());
    if (rules.length === 0) contentEl.createEl("p", { text: "Nothing is unloaded — the whole vault is on this device." });
    for (const rule of rules) {
      const wild = rule.folder.includes("*");
      const s = wild ? null : folderStats(this.host, rule.folder);
      const desc = rule.keep
        ? "exception: kept on this device"
        : s
          ? `${s.cloud} files in the cloud (${formatBytes(s.cloudBytes)})` +
            (s.resident ? ` · ${s.resident} on this device` : "")
          : "wildcard rule";
      const row = new Setting(contentEl).setName(`${rule.keep ? "↓ " : "☁ "}${rule.folder}`).setDesc(desc);
      if (wild) continue; // hand-written wildcard: edit it in the rules below
      row.addButton((b) =>
        b.setButtonText(rule.keep ? "Unload again" : "Load back").onClick(async () => {
          this.close();
          if (rule.keep) await this.host.unloadFolder(rule.folder);
          else await this.host.loadFolder(rule.folder);
        }));
    }

    new Setting(contentEl)
      .addButton((b) =>
        b.setButtonText("Unload a folder…").setCta().onClick(() => {
          this.close();
          new FolderPickModal(this.app, knownFolders(this.app, this.host.cloudOnly()), "Folder to keep in the cloud only", (f) =>
            void this.host.unloadFolder(f)).open();
        }))
      .addButton((b) =>
        b.setButtonText("Clear unloaded folders again").setTooltip(
          "Unloaded folders refill with notes you create or download on this device. This removes the " +
            "ones already uploaded to the cloud.",
        ).onClick(async () => {
          this.close();
          await this.host.evictResident();
        }));

    // Advanced: the rules as text, gitignore-style. Applied on the button, never per keystroke —
    // applying a rule deletes local copies.
    const details = contentEl.createEl("details");
    details.createEl("summary", { text: "Edit rules (advanced)" });
    details.createEl("p", {
      cls: "setting-item-description",
      text:
        "One folder per line, gitignore-style: `wiki` unloads wiki/, `!wiki/питание` keeps that " +
        "subfolder on the device, `*` matches one path segment and `**` any number. The last " +
        "matching line wins. Paths start at the vault root.",
    });
    const area = details.createEl("textarea", { cls: "vault-s3-unload-rules" });
    area.rows = 8;
    area.style.width = "100%";
    area.value = this.host.rules().join("\n");
    new Setting(details).addButton((b) =>
      b.setButtonText("Apply rules").onClick(async () => {
        this.close();
        await this.host.applyRules(area.value.split("\n").map((l) => l.trim()).filter(Boolean));
      }));
  }
}

/** Shown when a fresh, EMPTY note's name matches a cloud-only note — almost always a click on a
 * link Obsidian couldn't resolve because the target isn't on this device (§7.3). */
export class CloudNoteModal extends Modal {
  constructor(
    app: App,
    private newPath: string,
    private cloudPath: string,
    private onDownload: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const name = this.newPath.split("/").pop()?.replace(/\.md$/, "") ?? this.newPath;
    this.titleEl.setText(`"${name}" is in the cloud`);
    this.contentEl.createEl("p", {
      text:
        `A note with this name exists at "${this.cloudPath}", but it isn't on this device (its ` +
        `folder is unloaded, or it's over the download size limit). Creating a second note with the ` +
        `same name makes links ambiguous on every device.`,
    });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Keep new note").onClick(() => this.close()))
      .addButton((b) =>
        b.setButtonText("Download & open it").setCta().onClick(() => {
          this.close();
          this.onDownload();
        }));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Is `folder` unloaded under the given rule lines? Re-exported for main.ts's menu labels. */
export function folderIsUnloaded(lines: string[], folder: string): boolean {
  return isFolderUnloaded(parseUnloadRules(lines), folder);
}
