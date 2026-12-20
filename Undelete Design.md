# Undelete — recovering deleted files (design)

> Status: **proposed, awaiting review.** Plugin-only, plus one pure helper in `packages/core`. No
> protocol change, no new S3 writes, no IAM change. git-sync does not change. References like §2.9
> point into [IMPLEMENTATION.md](IMPLEMENTATION.md).
>
> Open questions for the reviewer are collected in §13. Where the design takes a default, it says
> so and why.

## 1. Problem

On 2026-12-20 at 06:37 UTC a note and the image embedded in it were deleted on one device, in
the same sync revision (rev 12465):

```
<folder>/<note>.md
<folder>/_files/<image>.png
```

The plugin has **no way to get them back**. Nothing in the settings and no command does it, and
the version-history panel (§4.12) works only for a file that still exists: it opens from the file
menu of a file, so a deleted file has no menu to open it from. §2.9 says it plainly: *"Recovering a
deleted file is a separate feature, not part of this panel."* This is that feature.

Three things make the problem worse on this vault:

- **The vault deletes for good locally.** `app.json` has `trashOption: "none"`, so Obsidian does
  not move a deleted file to the system trash or to `.trash/`. The local copy is gone at once.
- **File recovery does not help.** Our safety net (§4.12) saves a copy only *before sync
  overwrites* a file, and Obsidian's File recovery keeps only `.md`/`.canvas`. A deleted image is in neither.
- **The delete reaches every device in seconds.** Every peer applies the tombstone, so there is no
  device left that still has the file.

## 2. The bytes still exist: what we can rely on

Nothing new has to be stored. The protocol already keeps everything an undelete needs:

| Fact | Where it is defined | What it gives undelete |
|---|---|---|
| A delete is a **tombstone in the journal**. The protocol never calls `DeleteObject` on `files/<path>` | §2.8, `engine.ts` push and `git-sync/main.ts`: a tombstone is a delta entry only | The object `files/<path>` is still there. Its **current S3 version is the last content the file had** |
| The bucket has **S3 Versioning on** and no lifecycle rule | §2.1, §8 | Every earlier version is also there |
| The **snapshot keeps tombstones** | `foldDeltas` copies every entry, tombstones included, with `rev`, `by` and `at`. Nothing ever drops them | The list of deleted files is **complete and of any age**, even after the deltas are pruned at 30 days |
| `at` on a tombstone is the delete time; `by` is the device that deleted it | §2.2 | "Deleted 06:37 today on `<device>`" |
| `renamedTo` marks the old side of a rename | §2.2, §2.8 | A rename is not shown as a delete |
| The GitHub mirror has the file in git history | §5 | A fallback that already works today (§10) |

So the list of deleted files is `snapshot ⊕ newer deltas` (`loadRemoteState`, already used by
`forceDownload`), filtered to tombstones. The content is one `GET files/<path>`.

## 3. Prior art

| System | Where the user finds it | What it shows | Retention |
|---|---|---|---|
| **Obsidian Sync** | Settings → Sync → *Deleted files* → *View* | flat list, path + delete time; restore one or all | plan history (1 or 12 months) |
| **Dropbox** | *Deleted files* page; also *show deleted files* inside a folder | grouped by delete event ("23 files deleted by X") | 30–180 days |
| **Google Drive / OneDrive** | *Trash / Recycle bin* | flat list, original location, restore to the same place | 30 days |
| **git** | `git log --diff-filter=D` | per commit | forever |

What we take from it:

1. **Put it where the user looks.** The user looked in the plugin's settings. Obsidian Sync puts
   the same feature there. So the main way in is a **button in the settings tab**, plus a command.
2. **Group by delete event** (Dropbox). One mistaken delete is often several files: a note and its
   attachment (this case), or a whole folder. Restoring them one by one is how a user forgets one.
3. **Restore to the original place.** Links from other notes then work again with no change.

## 4. Goals and non-goals

**Goals**

- G1. List every file whose latest state in the cloud is "deleted", newest first, with path, delete
  time, deleting device and size.
- G2. Preview the content (text, and images) before restoring.
- G3. Restore one file, a whole delete event, or a note **together with the deleted files it
  links to**, at the original paths.
- G4. Work on desktop and on mobile, with the same modal layout as version history (§4.12).
- G5. No protocol change and no extra S3 writes: a restore is an ordinary new revision.

**Non-goals**

- Files that were created and deleted **before they were ever pushed**. They never reached S3. The
  answer for those is the local trash setting (§10).
- Emptying the trash or deleting forever. Nothing in the protocol needs it, and it would be the
  first `DeleteObject` on `files/`, which is a bigger decision.
- Undelete from git-sync or the MCP server in this round. The core helper is pure, so the MCP
  server can add a tool later (§11).

## 5. Data model: what a "deleted file" is

A pure function in `packages/core/src/history.ts`:

```ts
export interface DeletedFile {
  path: string;          // the key as stored
  rev: number;           // revision of the tombstone
  at?: string;           // delete time; absent on legacy tombstones (§2.2)
  by: string;            // device id, or "git-sync" when the file was deleted in git
}

/** Tombstones in a folded state that are real deletes. Pure. Newest first. */
export function listDeletedFiles(state: Snapshot): DeletedFile[];
```

A path is listed when **all** of these hold:

1. Its folded entry is a tombstone (`isTombstone`).
2. It has **no `renamedTo`**. That is a rename, and the file lives on under the new name.
3. No **live** entry has the same `canonicalKey` (§2.8a). A case-only rename leaves the old casing
   as a tombstone. `foldDeltas` already collapses those, and the check makes sure anyway.
4. The path is not excluded on this device (`isExcluded`), so the modal never offers to restore a
   file the sync would refuse to push.

Order: `rev` descending. `rev` is dense and total, so it orders correctly even where `at` is
missing. For a legacy tombstone with no `at`, the row says *"deleted before \<date of the next
tombstone that has one\>"* instead of showing a guessed time.

**Size and content** are not in the tombstone. They come from S3 when a row is opened:

- `listVersions(files/<path>)` (one request, already used by version history). The version with
  `isLatest: true` is **the last content before the delete**, because a tombstone writes no object.
  The modal restores that one by default. The older versions are listed under it, exactly like the
  version-history panel, so the user can also pick an earlier version of a deleted file.
- If `listVersions` is not available (`s3:ListBucketVersions` missing, §2.9), fall back to a plain
  `GET files/<path>` and say that older versions can't be listed.
- If the object is missing (a lifecycle rule or a manual clean-up removed it), the row says
  *"content no longer in the cloud"* and points to the git mirror and the backups (§10).

### Delete events

Rows are grouped into **events**. An event is all tombstones with the same `rev`. A delta is one
push of one device, so a deleted folder or "note + attachment" in one sync arrive as one event. That
is exactly rev 12465.

Two deletes made close together can still land in two pushes, because the push is debounced. So
events of the **same device** whose `at` are **within 60 s** of each other are joined into one
group. If they are farther apart they stay separate. The 60 s is a constant (`UNDELETE_EVENT_GAP_MS`,
§11 of IMPLEMENTATION.md).

### Linked deleted files

The image here was deleted together with the note, so the event finds it. It would not if the
attachment had been deleted in another push. So, when a **note** is selected, the modal also reads
its last content, collects its links and embeds (`[[…]]`, `![[…]]`, `![](…)` relative links), and
resolves each one with the same rules `forceDownload` uses (§4.7.1: exact path, then the path
relative to the note, then basename with shortest-path tiebreak). It resolves against **live files
and deleted files**. Links that resolve to a deleted file are offered as *"Also restore 1 linked
file"*, checked by default.

A link that already resolves to a live file is left alone, because it does not need restoring.

## 6. UI

### Ways in

| Entry point | Opens |
|---|---|
| **Settings → Vault S3 Sync → "Deleted files…"** button | the modal, all deleted files |
| Command **"Restore deleted files…"** | the same |
| Folder file menu **"Deleted files in this folder (S3 sync)"** | the modal, filtered to that folder and its subfolders |
| CLI **`vault-s3-sync:deleted [--folder <path>] [--since <date>]`** | text list (rev, time, device, path) |
| CLI **`vault-s3-sync:undelete --path <path> [--linked]`** | restores, prints what it wrote |

The CLI handlers follow `vault-s3-sync:history` (§4.12) and are feature-detected the same way.

### The modal

The same markup as `VersionHistoryModal`, on purpose: Obsidian's own classes, `mod-sidebar-layout`
on desktop only, one pane at a time on a phone (§4.12). Most of the code is shared. The detail pane
**is** the version-history view of the selected file.

```
┌ Deleted files ──────────────────────────────────────────────────────────────────┐
│ [ search path…            ]  [ All folders ▾ ]                                  │
│                                                                                 │
│ Today                            │ <folder>/<note>.md                           │
│ ▾ 06:37 · <device> · 2 files     │ Deleted today 06:37 on <device>              │
│     <folder>/<note>.md           │ Last version: <date> · <size>                │
│     <folder>/_files/<image>.png  │ ┌──────────────────────────────────────┐     │
│ 1 Dec                            │ │ (the note's text / the image)        │     │
│ ▸ 10:08 · <device> · 1 file      │ └──────────────────────────────────────┘     │
│ 27 Nov                           │ Older versions (5) ▸                         │
│ ▸ 23:47 · <device> · 1 file      │ ☑ Also restore 1 linked file                 │
│                                  │ [ Restore ]  [ Restore all 2 in this event ] │
│ Show older than 90 days          │                                              │
└─────────────────────────────────────────────────────────────────────────────────┘
```

(Sketch only; the names and times in it are placeholders.)

- **List**: events grouped by day, newest first. Each event folds open to its files. The default
  window is the last **90 days**, with *"Show older"* at the end. The snapshot keeps tombstones for
  ever, so the full list can be long, and old deletes are mostly deliberate.
- **Search** filters by path (substring, case-insensitive). The folder filter comes from the
  folder menu or the drop-down.
- **Detail**: text preview for text, an `<img>` from a blob URL for images (png/jpg/gif/webp/svg),
  metadata only for other binaries and for anything over `PREVIEW_MAX_BYTES`. Restore still works
  for those, as in version history.
- **Buttons**: *Restore* (this file, plus the checked linked files), *Restore all N in this event*.

## 7. Restore mechanics

A restore is the **same thing version history already does**: write the bytes locally, mark them
dirty, let the ordinary push publish them as a **new revision**. The new entry has a higher `rev`
than the tombstone, so every peer and git-sync pull it as an ordinary new file. Nothing in S3 is
rewritten, and the restore itself is visible in the journal and in version history.

Steps per file:

1. Fetch the chosen version, pinned by `versionId`. Check its MD5 against the ETag.
2. Pick the target path (see "The path is taken" below). Create missing parent folders.
3. Write with `vault.createBinary`, so the metadata cache, open views and other plugins see a
   normal create event. Set `mtime` to now. That makes the delete-vs-edit rule (§2.8) pick the
   restore: it is newer than the tombstone.
4. Mark the path dirty and **start a sync cycle right away**.

Step 4 differs from version history on purpose. Version history waits for the debounce because a
restore there is usually the start of editing (§4.12). An undelete is usually the end: the user
wants the file back on every device, and on a phone the next thing they do is close the app. If
the cycle can't run (offline, paused), the path stays in `pending.json` (§4.4a) and goes up next
time.

Restoring several files (event, linked files) writes **all files first, then runs one cycle**, so
they arrive in one delta. Peers then see the note and its image appear together.

### Edge cases

| Case | Behavior |
|---|---|
| **The path is taken**: a live file now exists at that path, or a case/NFC variant of it | Don't overwrite. Restore as `<name> (restored YYYY-MM-DD).<ext>` next to it and say so. Links that point to the original name will reach the live file, not the restored one. The notice says that too. The user can instead open version history of the live file, which may be the better tool here. |
| The parent folder is in **`excludedFolders`** | The row is not listed (§5 rule 4). |
| The path is in an **unloaded** (cloud-only) folder on this device (§4.7.2) | Restore writes it locally, so it becomes a resident file. That is how unload already treats a file created in an unloaded folder: it stays and syncs. The notice says the file is now on this device. |
| The file is over **`maxDownloadMB`** | Restore downloads it anyway, because the user asked for it, but the button shows the size (*"Restore (38 MB)"*). |
| The file is over **25 MB** (S3-only, not in git) | Works the same. git-sync will skip it again as before. |
| The device is **offline** | Listing needs S3, so the modal says it can't reach the cloud. Nothing is written. |
| The tombstone was written by **git-sync** (the file was deleted in the GitHub repo) | Restore works the same. git-sync pulls the new entry and puts the file back in git. |
| A peer that was **offline since before the delete** still has the file, edited | Already handled by the merge rules: it pulls the tombstone and then the restore, or it pushes its newer edit. Either way the file ends up live. |
| The user restores the **same file twice** | The second time the path is taken by the first restore. Before writing, the modal compares the hash with the live file. If they're the same it says *"already restored"* and writes nothing. |

Restore never deletes anything and never changes a tombstone. If the user made a mistake, they
delete the restored file again.

## 8. Performance

- **Listing** = `loadRemoteState`: one `GET snapshot.json.gz` plus the deltas since the snapshot
  (at most about a day of them, because compaction runs every 24 h). That is what a cold-path pull
  and `forceDownload` already do. The size of `snapshot.json.gz` on this vault is the cost to
  measure on a phone before shipping. The result is cached for as long as the modal is open.
- **Opening a row** = one `ListObjectVersions` plus one `GET` of the selected version.
- **Linked files** = parse one note, then look up names in the state already loaded. No requests.
- **Startup: nothing.** The feature does no work until the modal opens. That keeps the rule that
  startup stays empty.

If the snapshot ever becomes too large for mobile, the fix is the index from §2.9
(`index/history.json.gz`), written by git-sync at compaction, with a `deleted` section. It is not
needed now.

## 9. Retention: how long a deleted file can be restored

- **The list** has no age limit: tombstones are never removed from the snapshot.
- **The content** lasts as long as the S3 object versions. Today the bucket has **no lifecycle
  rule**, so that means for ever. If a `NoncurrentVersionExpiration` rule is ever added (to save
  storage), it limits version history **and** undelete. The latest version of `files/<path>` is
  current, not noncurrent, so a noncurrent-only rule keeps the last content and drops only older
  versions. A rule that expires *current* versions would remove it. SETUP.md gets a warning saying
  this.
- If anything ever starts removing tombstones from the snapshot (garbage collection), undelete has
  to be considered first. IMPLEMENTATION.md §2.5 gets a line saying this.

## 10. Today, and mitigations outside this feature

**Recovering this incident now.** Until the feature ships, the files can be restored from the
GitHub mirror, which has them in history:

```bash
git log --diff-filter=D --name-only -- '<folder>/'        # find the commit
git checkout <commit>^ -- '<folder>/<note>.md' \
  '<folder>/_files/<image>.png'
```

Commit that through the usual PR. git-sync then pushes the files to S3, and every device pulls
them. Files over 25 MB are not in git, so for those the only way is S3 (`aws s3api
list-object-versions` and `get-object --version-id`) or the restic backups ([BACKUP.md](BACKUP.md)).

**Turn on the local trash.** Settings → Files and links → *Deleted files* → **"Move to Obsidian
trash (.trash folder)"** or **"Move to system trash"**. `.trash/` is excluded on both legs (§6), so
this is safe with sync: the delete still syncs, but the device that deleted the file keeps a copy it
can bring back at once, including files that were never pushed. `trashOption` lives in
`.obsidian/app.json`, which syncs, so changing it on one device changes it everywhere.

## 11. Other clients later

`listDeletedFiles` is pure and lives in `core`, next to `fileHistory`. So the MCP server can add
`list_deleted_files` and `restore_deleted_file` later. The MCP server writes through the protocol
directly, so its restore would be a `CopyObject` of the chosen version onto `files/<path>` plus a
delta with a `FileEntry`. That is a server-side restore with no download, and it also works for
cloud-only and very large files. It is not used in the plugin because the plugin's own pull skips
its own writes (`by` echo suppression), so a server-side restore made by a device would not land on
that same device without extra work. Writing locally is simpler and reuses the tested push path.

## 12. Testing

- **core** (`packages/core/test/history.test.ts`): `listDeletedFiles` on folded states with plain
  deletes, renames (`renamedTo`, excluded), case-only renames, delete-then-recreate (excluded),
  recreate-then-delete-again (listed once, newest rev), legacy tombstones without `at`, and the
  grouping into events with the 60 s join.
- **plugin** (`packages/obsidian-plugin/test`, fake `Vault` + in-memory `StorageAdapter`): delete a
  note and its attachment, run a cycle, restore both, run a cycle. Check: one delta with two live
  entries, `rev` above the tombstone, bytes identical to the last version. A second fake device
  pulls and gets both files. Also: path-taken renames to `(restored …)`; second restore is a no-op;
  excluded paths are not listed; restore while offline leaves the path in `pending.json`.
- **Link resolution**: `![[<image>.png]]` in a deleted note resolves to the deleted
  attachment, not to a live file of the same basename elsewhere, when the relative path matches.
- **Manual**, on desktop and Android: the modal layout in both modes, image preview, the settings
  button, and timing the listing on the phone with the real snapshot.

## 13. Open questions for review

1. **Sync right after restore** (§7 step 4). The default here pushes at once, unlike version
   history. Should both behave the same?
2. **Default list window**: 90 days with "Show older". Or all, or 30?
3. **Event join gap**: 60 s, same device. Is that the right width?
4. **Taken path** (§7): restore under a new name (default), or refuse and point to version history?
5. **Linked files checked by default**: yes (default) or no?
6. **CLI `undelete`**: needed in the first version, or is `deleted` (listing) enough?
7. **Version**: this is a feature, so per the release process it ships as the next minor with no
   manual bump. Agree?
