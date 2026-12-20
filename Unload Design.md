# Unload — per-device cloud-only folders (design)

> Status: **implemented** (plugin 0.49). As-built reference: IMPLEMENTATION.md §4.7.2. Plugin-only:
> git-sync, the MCP server and the protocol in `packages/core` do not change. References like §4.7
> point into [IMPLEMENTATION.md](IMPLEMENTATION.md).
>
> Decisions taken after review (§14): subfolders can be kept inside an unloaded folder, with
> gitignore syntax (§3a); notes created in an unloaded folder stay on the device; the size cap and
> Unload share one "cloud-only" concept and index (§6).

## 1. Problem

The vault holds everything — diary, health data, money records, archives — and a phone needs maybe a
fifth of it. Every file on the device costs:

- **Obsidian startup and indexing.** The metadata cache parses every note on launch. This is the main
  cost and the main reason for this feature.
- disk space, the size of `state.json.gz`, and the time of the on-demand offline scan (§4.4).

`maxDownloadMB` (§4.7) already keeps *large files* in the cloud per device. Unload does the same for
**whole folders**, picked by the user: "keep `health/diary/` and `money/` in the cloud on this phone".

## 2. Prior art

| System | What deselecting does | A file created locally inside it | Name collision |
|---|---|---|---|
| **Dropbox Selective Sync** | removes the local copy; stays in the cloud | — (the folder is gone locally) | creating a folder with the same name locally produces a separate *"(Selective Sync Conflict)"* folder: both kept, user sorts it out |
| **OneDrive Files On-Demand / iCloud "Optimize Storage"** | keeps an OS-level **placeholder** (name visible, bytes in the cloud), downloads on open | syncs normally | can't happen: the placeholder holds the name |
| **Obsidian Sync — excluded folders** | stops syncing that folder on this device | stays local, never synced | — |
| **git sparse-checkout** | files outside the checkout cone are absent from disk | untracked until you widen the cone | git reports it when you widen |
| **Syncthing ignore / Remotely Save skip paths** | the path is not synced at all, both ways | local-only | — |

Lessons:

1. **Placeholders are the best UX, but Obsidian can't do them.** Obsidian has no notion of a
   placeholder file. A stub `.md` would be indexed like a real note, read by Dataview / vault-checks /
   templates, and could be "fixed" or edited, at which point the stub's bytes would overwrite the
   real note in the cloud. Binary files have no stub form at all. **Rejected.**
2. **"Local-only" (Obsidian Sync, Syncthing) is the dangerous answer to "what happens to a new note
   in there".** The user writes a note on the phone, thinks it's synced, loses the phone, and the
   note is gone. We already have that mode: `excludedFolders`. Unload must not be a second copy of it.
3. **Dropbox's rule on collisions is the right instinct:** never let one side silently replace the
   other; keep both and show it.

## 3. Terms

| | **Excluded folder** (exists today) | **Unloaded folder** (new) |
|---|---|---|
| Meaning | local-only: this device doesn't share it | cloud-only: this device doesn't keep a copy |
| Local files | kept | **removed** (once safely in S3) |
| Remote changes | ignored | not downloaded, **unless the file is resident** |
| Local new/edited files | never uploaded | **uploaded as usual** |
| UI name | "Local-only folders" | "Cloud-only folders" / command verb **Unload** |

A file in an unloaded folder is **resident** if it is on this device and tracked in `state.files`.
Unloading evicts the resident files; afterwards a file becomes resident again only because the user
created, moved in or downloaded it.

## 3a. Rule syntax (borrowed from `.gitignore`)

Stored per device as `unloadRules: string[]`, one folder per line:

```gitignore
# phone — comments go on their own line, as in git
health/diary
wiki
!wiki/питание
diary/*/attachments
```

`health/diary` unloads that folder (a trailing `/` is optional), `wiki` unloads `wiki/…`,
`!wiki/питание` keeps that subfolder on the device, and in `diary/*/attachments` `*` matches one path
segment (`**` matches any number).

- **Last matching rule wins**, as in git, so an exception comes after the rule it carves out of.
- Patterns are **anchored at the vault root** (as if every line started with `/` in git). An
  unanchored `attachments` = "any folder of that name anywhere" is a foot-gun when the effect is
  deleting local copies.
- **Unlike git, `!` re-includes a folder inside an unloaded parent.** Git can't re-include a file
  whose parent directory is excluded, because it never descends into it. We evaluate every path
  against every rule, so `wiki` + `!wiki/питание` does what it says.
- Folders only: a rule matches the paths *inside* the folder, never a file of the same name.
- Matching is by node identity (`canonicalKey`: case-insensitive, NFC).

The folder menu writes these lines for you. **Unload**/**Load** on a folder sets its whole subtree:
it drops the rules *inside* that folder and appends one line only if it's still needed. Load on
`wiki/питание` inside an unloaded `wiki` appends `!wiki/питание`; Load on `wiki` just removes the
`wiki` line. Hand-written wildcard rules are never touched by the menu.

## 4. The core rule

> **Unload controls downloads only. A resident file syncs normally, in both directions.**

Stated as an invariant the engine keeps:

> For a path under an unloaded prefix: **`state.files[path]` exists ⟺ the file is on this device.**
> Remote entries for non-resident paths are not applied. They go into the **cloud-only index**
> (§6) instead.

Why resident files must also *receive* updates, and not only send them: `push()` does not merge (§4.3).
If pull skipped remote edits to a resident file, the next local edit would be uploaded against a
stale baseline and **silently revert** the other device's edit. That is the lost update that the
baseline revalidation (§4.3) exists to prevent. So a resident file is a fully synced file. Unload
never makes an *existing* file go stale.

Everything below follows from this rule.

## 5. Behaviour, event by event

| Event on this device | Result |
|---|---|
| Remote edit/create of a **non-resident** path | not downloaded; cloud-only index updated; cursor advances |
| Remote edit of a **resident** path | applied normally (download, or union-merge if also edited here) |
| Remote delete of a resident path | applied: deleted here |
| Remote delete of a non-resident path | dropped from the cloud-only index |
| Remote rename *into* an unloaded folder (of a resident note) | old path's tombstone applies; the new path is non-resident → the note leaves this device. That's what "unloaded" means |
| Remote rename *out of* an unloaded folder | the new path is a normal path → downloaded |
| **User creates a note in an unloaded folder** | **uploaded**; it stays resident. See the answer in §7.1 |
| User moves a note *into* an unloaded folder | ordinary rename: upload the new path, tombstone the old one. It stays resident until evicted |
| User edits / deletes a resident file | ordinary edit / tombstone |
| Offline scan | non-resident paths aren't in `state.files`, so they are never "missing" and never tombstoned; the mass-missing guard (§4.4) is unaffected |
| Size cap | still applies to resident files and to Load |

## 6. The cloud-only index

Pull currently *discards* entries it doesn't apply (excluded paths, over-cap files). For unloaded
paths it keeps them instead, in a per-device index persisted inside `state.json.gz`:

```ts
interface CompactState {
  r: number;
  f: Record<string, CompactEntry>;          // resident / normal files (unchanged)
  c?: Record<string, [hash, size, rev]>;    // NEW: live remote entries under unloaded prefixes
}
```

- **Built** at Unload time from the full remote state (`loadRemoteState`, as force-download already
  does, §4.7.1). After that, **maintained by pull for free**: every skipped live entry is upserted and
  every skipped tombstone deletes its key. Both cold and warm paths feed it.
- **Cost:** one compact triple per cloud-only file. That's smaller than the `f` entry the file had
  before, so `state.json.gz` doesn't grow.
- **What it gives us, offline and with no extra requests:**
  - **collision detection** for new local files (§7.2), the one thing that otherwise needs a full
    remote listing;
  - "this note exists in the cloud" for unresolved links (§7.3);
  - per-folder file counts and sizes in the Manage dialog;
  - a list of folders to offer under **Load…** even when they no longer exist on disk.
- It's a *hint*, never authority. Load and Download always confirm against the live remote state, and
  a lost or corrupt `c` is simply rebuilt on the next Unload or Load.

**The size cap is part of the same concept** (decided in review). A file skipped for being over the
cap goes into the same index, so the collision guard (§7.2) and the name lookup (§7.3) cover it too.
That closes the same overwrite hole for big files. The residency rule applies to the cap as well. A
file this device already holds is kept current even if it grows past the cap. Before this change it
went stale, and its next local edit was pushed over the newer remote version unmerged, the same lost
update §4 rules out.

## 7. The three hard questions

### 7.1 The user creates a note in an unloaded folder: synced, merged or denied?

**Synced up, and kept on the device.**

- *Denied:* Obsidian can't veto a create. We could only delete or move the file afterwards, which
  destroys work or surprises the user. Rejected.
- *Local-only:* that is `excludedFolders`, and it means silent data loss when the device dies (§2,
  lesson 2). Rejected.
- *Synced:* a note created on the phone ends up on every device like any other note. Only *other
  people's* files in that folder stay in the cloud. This is also the existing size-cap rule
  ("uploads are never capped"), so the plugin keeps a single mental model.

The new note stays resident, so the user can keep editing it. To clear it off later, run **Unload**
on the folder again: it evicts every clean, published resident file.

### 7.2 Same path: a new local file collides with a cloud-only file

Example: `diary/2026/2026-12-20.md` is cloud-only here, and the user (or a template, or a daily-note
plugin) creates a new local file with the same path. Without a guard, the push would see a file with
no baseline, upload it and claim the next rev. The remote note would be **replaced** (recoverable only
from version history, which the user won't know to look in). That case must not happen.

**Rule:** before `push()` uploads a path that has **no baseline** and lies under an unloaded prefix,
it looks up the path's `canonicalKey` (case + NFC identity, §4.4) in the cloud-only index. On a hit,
the push doesn't upload. It hands the path to `applyRemote` as a **conflict** against the live remote
entry, i.e. the existing machinery decides:

- **text note** → `unionMerge("", local, remote)`. Both contents are kept and the merged file is
  uploaded. This is exactly what happens today when two devices create the same note concurrently.
- **binary / config** → we **deviate** from the normal freshest-wins rule (§4.8), since the user didn't
  know a cloud copy existed. The local file is saved as `<name> (conflict <deviceId>).<ext>`, the cloud
  file is downloaded to its own path, and both are kept. This is Dropbox's rule (§2, lesson 3).

Either way the file is resident afterwards, and a Notice explains: *"«2026-12-20» already existed in
the cloud copy of unloaded folder `diary/` — merged."*

The common real-world trigger is the daily-note or template plugin creating "today's" note in an
unloaded diary folder. With this rule that just works: the user gets the existing note, merged.

### 7.3 Same name, different folder (Obsidian's name-level collision)

Obsidian resolves `[[Foo]]` by basename, so a cloud-only `archive/Foo.md` makes the link
**unresolved** here. Clicking it creates a *new* empty `Foo.md` in the default folder. Now the vault
has two `Foo` notes and links become ambiguous **on every device**. This doesn't depend on the sync
protocol at all, which is why it's easy to miss.

**Rule:** on the vault `create` event of an `.md` file, look up its basename in a basename map derived
from the cloud-only index. On a hit:

- the new file is **empty** (a fresh link-click): show a modal: *"«Foo» exists in the cloud
  (`archive/Foo.md`, unloaded here). Open it?"*. Answering **Download & open** deletes the empty new
  note, downloads that one file (it becomes resident) and opens it. **Keep new note** leaves both.
- the new file **has content** (a template or a paste): only a Notice. Never touch content the user
  wrote.

The existing **Force download linked files of this note** command (§4.7.1) already resolves links
against the remote state, ignoring the size cap. It must also ignore Unload; rename it **Download
linked files missing on this device**. It then covers "open this hub note and pull just the notes it
links to".

### 7.4 Folder-level operations on a partly resident folder

- **Rename** `archive/` → `old/` on this device: Obsidian moves only the resident files. The cloud-only
  ones stay under `archive/`, so the folder is effectively split. We can't veto that. On the `rename`
  event of an unloaded prefix, show a Notice: *"Only N files on this device were moved; M cloud-only
  files remain in `archive/`. Load the folder first to move all of it."* The unload entry stays on the
  old prefix.
- **Delete** of an unloaded folder: deletes and tombstones only the resident files. Same Notice: the
  cloud-only files are untouched. A local action never deletes files the device doesn't have. That's
  a feature, and the Notice makes it visible.

## 8. Operations

### 8.1 Unload a folder

Runs as one **serialized engine cycle** (a new `unloadPrefixes` field on the request, like
`forcePaths`), so it can't interleave with a pull:

1. **Validate.** Refuse the vault root, the config dir (`.obsidian/**`), `ALWAYS_EXCLUDED` and excluded
   folders. Normalize the prefix to a trailing `/`. A prefix nested in one that is already unloaded is
   a no-op. A parent subsumes the children it covers (they're removed from the list).
2. **Publish first.** Run a normal pull + push, so everything authored here is in S3.
3. **Pick the files to evict.** Evict a file only if **all** of these hold: it's tracked, it isn't
   dirty, and its on-disk hash equals `state.files[path].hash`. Files with unpublished changes stay
   resident and are reported ("3 files kept: not uploaded yet"). It works offline: anything recorded in
   state has already been published.
4. **Build the cloud-only index** for the prefix from `loadRemoteState`. If offline, seed it from the
   evicted entries' own state.
5. **Persist the rule** to `unloadRules` in `data.json` first.
6. **Forget, persist, then delete.** Drop the evictable files' `state.files` entries, put them in the
   index, and **persist state before deleting any file**. Then delete each file inside the `applying`
   set, re-checking its hash first (a file edited in that instant stays). This order is the safe one.
   A crash after the persist leaves untracked files whose bytes match the index, and the collision
   guard simply adopts them. The other order would leave state tracking files that are gone, which a
   later offline scan would tombstone off every device. A delete event that slips past echo suppression
   finds no baseline and nothing on disk, a documented no-op (§4.4a). **No tombstone can be produced**,
   whatever the ordering of events.
7. Remove now-empty subdirectories, but **keep the top folder** as an empty directory. It stays visible
   in the file explorer (with a badge, §9) and can be right-clicked to load back.
8. Persist state and show a Notice: *"Unloaded `health/diary/`: 2 314 files, 41 MB freed, 3 kept."*

### 8.2 Load a folder back

The files are older than the cursor, so an incremental pull will **never** bring them. Load is a scoped
catch-up, again one serialized cycle:

1. Remove the prefix from `unloadedFolders`.
2. `loadRemoteState`, then run every live entry under the prefix through `applyRemote` as a normal
   pull. The size cap still applies, and a resident file that changed on both sides merges as usual.
3. Drop the prefix's keys from the cloud-only index.

This is the same code path a **scoped Resync** would need. See §12: re-enabling an excluded folder
needs it too, and doesn't have it today.

### 8.3 Download one cloud-only file

From the Manage dialog, the link modal (§7.3) or the linked-files command: fetch the file, record it,
and it becomes resident. Same engine path as force-download.

## 9. UX: managing it without editing paths

The list is stored as a setting (`unloadedFolders: string[]` in per-device `data.json`, which already
never syncs, §6). **Nobody should have to type paths**, though:

1. **Folder context menu** (`file-menu` with a `TFolder`, which also works for long-press on mobile):
   **Unload from this device** / **Load onto this device**. This is the primary entry point.
2. **Command palette:** **Unload this note's folder** (the folder of the active note, with a picker to
   go up to a parent folder), plus **Load a folder…** (a fuzzy picker over unloaded folders) and
   **Manage cloud-only folders…**. These commands matter on mobile, where long-press menus are fiddly.
3. **Manage dialog:** one row per unloaded folder with cloud-only count and size (from the index),
   resident count, and **Load back** / **Evict resident files** buttons. Plus **Unload a folder…**,
   whose picker lists folders from the remote state, so it works even for folders that aren't on disk.
4. **Confirmation before unloading**, showing the facts: *"Unload `health/diary/` from this device?
   2 314 files (41 MB) will be removed here and stay in the cloud. Notes you create there will still
   sync."*
5. **File-explorer badge:** a ☁ after unloaded folder names, done with a small injected stylesheet
   keyed on the explorer's `data-path` attribute:
   `.nav-folder-title[data-path="health/diary"]::after { content: " ☁"; }`. No DOM patching, cheap,
   and it degrades to "no badge" if Obsidian changes its markup.
6. **Settings tab:** the rules as a list with a ✕ per entry (✕ on an unload rule = Load back, on an
   exception = remove it), plus the same **Manage…** button. The rules *as text* (for `!` exceptions
   and wildcards) live in Manage → "Edit rules (advanced)" and are applied **on a button with a
   confirmation, never per keystroke**, because applying a rule deletes local copies. The existing
   "Excluded folders" field is renamed "Local-only folders (excluded)", so the two modes read as
   opposites, and it now commits on blur.
7. The sync summary Notice already reports `· N kept in cloud (over size limit)`. Unloaded skips are
   **not** counted there, because they're expected and would show up on every cycle.

### Why not a note (`Unload.md`)

As you noted, note names are vault-global, and notes **sync**. One `Unload.md` would make every device
unload the same folders. Per-device notes (`Unload (pixel-7).md`) would pollute the vault, sync
everyone's lists everywhere, and break when a device id changes. The list is device state, and the
plugin's `data.json` is already the per-device store.

## 10. Effect on the other legs and the protocol

None. Unload is a filter on what *this device* applies, plus a local index. It writes no new kind of
entry and never tombstones on its own behalf. git-sync and the MCP server keep seeing a complete
vault, so there's nothing to mirror (the "both legs in lockstep" rule is about what each leg
*publishes*). The exclusion matrix (§6) gets one row:

| Path / pattern | Plugin | git-sync | Reason |
|---|:--:|:--:|---|
| user `unloadedFolders` | download-suppressed per device; resident files sync both ways; uploads always | — | keep mobile vaults lean |

## 11. Edge cases

- **`pending.json` (§4.4a):** dirty paths under an unloaded prefix still seed normally. They're
  uploads. Unload doesn't use `isExcluded`; it has its own predicate, `isUnloaded`, consulted only by
  pull's filter, the collision guard and eviction.
- **Copied/foreign state (§4.2):** `data.json` copied from another device carries its unload list.
  That's acceptable and visible in Manage. **Starter export (§4.10)** leaves `unloadedFolders` out: a
  new device starts full.
- **First-run bootstrap:** a fresh device with `unloadedFolders` preset (copied settings) must skip
  non-resident entries from the very first pull. Otherwise it downloads the whole vault only to evict
  it afterwards. It falls out of the filter for free.
- **Case/NFC variants:** all lookups (residency, index, collisions) go through `canonicalKey`, so
  `Archive/` and `archive/` are one prefix.
- **Resync everything** keeps the unload filter. It reconciles what this device holds, it doesn't load
  everything. The Resync confirmation mentions this.
- **Version history modal:** works for cloud-only files too (it reads S3). Reachable from the Manage
  dialog.

## 12. A gap found while reading: re-enabling an excluded folder

§4.6 says re-enabling an excluded folder is "a scoped first-run union merge", but the code doesn't do
that. Removing a prefix from `excludedFolders` only rebuilds the engine. Remote files in that folder
are older than the cursor, so they are **never pulled** until a full Resync (and local files created
while it was excluded are pushed only once the offline scan runs). Load (§8.2) needs exactly the
missing scoped catch-up, so the fix belongs in the same change: one `syncScope(prefix)` cycle used by
both.

## 13. Implementation plan

1. **Engine.** `unloadedFolders` in `EngineOptions`, `isUnloaded()`, the residency filter in
   `pull`/`applyChunked`, the cloud-only index in `CompactState.c` (load, save, upsert on skip), and the
   collision guard in `push` (baseless + index hit → conflict through `applyRemote`).
2. **Engine cycles.** An `unloadPrefixes` / `loadPrefixes` request (coalescing like `forcePaths`),
   `syncScope(prefix)` shared with excluded-folder re-enable, and the eviction ordering of §8.1.
3. **Plugin UI.** Folder menu items, the three commands, the Manage modal, the confirmation, the ☁
   badge stylesheet, the settings list, the `create`-event basename check (§7.3), and the folder
   rename/delete Notices (§7.4).
4. **Docs.** An IMPLEMENTATION.md §4.7.2 "Unloaded folders", the exclusion-matrix row, the §7.1
   setting, and the corrected §4.6 sentence.
5. **Tests** (`test/engine-unload.test.ts`, against the fake Vault + gated adapter):
   - unload evicts clean files, keeps dirty ones, and emits **zero tombstones** (assert the published
     deltas);
   - a remote edit to a non-resident path isn't downloaded and lands in the index; a remote delete
     removes it from the index;
   - a remote edit to a resident path **is** applied, which is the negative case for the lost-update
     argument of §4;
   - a new local file in an unloaded folder is uploaded;
   - same-path collision: the text union-merges, nothing is overwritten in S3; for binary, both copies
     are kept;
   - a case-variant collision (`Foo.md` vs `foo.md`);
   - Load restores every file whose revs are older than the cursor;
   - a crash between steps 5 and 6 of §8.1 converges (no tombstones, eviction completes on re-run);
   - first-run with a preset unload list never downloads the folder;
   - the offline scan after unload reports nothing missing.

## 14. Open questions

All three were settled in review:

1. **Subfolders kept inside an unloaded folder:** yes, with `!` lines in gitignore syntax (§3a).
2. **Auto-evict new notes:** no. Notes created on the device stay there. "Clear unloaded folders
   again" in Manage evicts them on demand.
3. **Size cap and Unload as one "cloud-only" concept:** yes. It's one index and one residency rule
   (§6), and it fixes the stale-resident-file loss for the cap as well.

Found during implementation and fixed alongside: when every entry of a pull was filtered out, the
pull didn't advance the cursor, so a device re-listed the same deltas on every poll until it next
pushed. It matters most for a device that unloads busy folders.
