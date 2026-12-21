# Setup Instructions

Order matters: **bucket → tool repo → GitHub Actions (seeds S3 from the repo) → plugin**.

## 1. S3 bucket

```bash
aws s3api create-bucket --bucket YOUR-VAULT-BUCKET --region YOUR-REGION \
  --create-bucket-configuration LocationConstraint=YOUR-REGION   # omit config for us-east-1

# Versioning is REQUIRED (merge bases come from old object versions)
aws s3api put-bucket-versioning --bucket YOUR-VAULT-BUCKET \
  --versioning-configuration Status=Enabled

aws s3api put-public-access-block --bucket YOUR-VAULT-BUCKET \
  --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
```

Optional: a lifecycle rule expiring *noncurrent* versions after ~90 days keeps versioning storage bounded.
It also bounds **version history** and the older versions offered by **Deleted files** (undelete);
a deleted file's *last* content is its current version, so it survives such a rule. Never add a rule
that expires *current* versions or deletes `files/` objects: that makes deleted files unrecoverable
(IMPLEMENTATION.md §4.12a).

## 2. Publish this tool repo

Push this `sync/` monorepo to GitHub (e.g. `your-user/vault-sync`). The workflow in your content repo checks it out at run time.

## 3. AWS auth for GitHub Actions (OIDC, no stored keys)

Create the GitHub OIDC provider (once per AWS account), then a role:

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com
```

Trust policy (`trust.json`) — restrict to your **content** repo:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
      "StringLike": { "token.actions.githubusercontent.com:sub": "repo:your-user/your-vault-repo:*" }
    }
  }]
}
```

Permissions policy (`perms.json`) — bucket-scoped:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::YOUR-VAULT-BUCKET/*" },
    { "Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": "arn:aws:s3:::YOUR-VAULT-BUCKET" }
  ]
}
```

```bash
aws iam create-role --role-name vault-s3-sync --assume-role-policy-document file://trust.json
aws iam put-role-policy --role-name vault-s3-sync --policy-name s3 --policy-document file://perms.json
```

## 4. Content repo (your vault's git repo)

1. Copy `templates/s3-sync.yml` → `.github/workflows/s3-sync.yml`.
2. Repo **Settings → Secrets and variables → Actions → Variables**:
   - `S3_SYNC_BUCKET` = YOUR-VAULT-BUCKET
   - `S3_SYNC_REGION` = YOUR-REGION
   - `S3_SYNC_ROLE_ARN` = arn:aws:iam::ACCOUNT_ID:role/vault-s3-sync
   - `S3_SYNC_TOOL_REPO` = your-user/vault-sync
3. Add to `.gitignore`:

   ```
   .sync-tool/
   ```

4. Optional `.s3syncignore` at repo root (gitignore syntax) — folders that stay **GitHub-only**, never pushed to S3.
5. **Settings → Actions → General → Workflow permissions**: "Read and write permissions" (the bot pushes sync commits). If `main` is branch-protected, allow the token to bypass or use a GitHub App.

Run the workflow once manually (**Actions → S3 sync → Run workflow**). First run pushes every tracked file to S3 and writes `snapshot.json.gz` + `.sync/state.json`. Check the run log for `appended delta rev=…`.

## 5. Obsidian plugin

Build and install:

```bash
npm install
npm run build:plugin
# → packages/obsidian-plugin/dist/main.js

mkdir -p YOUR_VAULT/.obsidian/plugins/vault-s3-sync
cp packages/obsidian-plugin/dist/main.js packages/obsidian-plugin/manifest.json \
   YOUR_VAULT/.obsidian/plugins/vault-s3-sync/
```

Enable it in **Settings → Community plugins**, then configure: bucket, region, access key ID / secret (see §6), optional key prefix, poll interval (default 15 s), excluded folders (one per line — local-only until removed from the list), device ID (make it distinct per device, e.g. `device:phone`).

First sync pulls the whole S3 state (seeded by step 4). If the vault already has local content, overlapping files with different content get union-merged — nothing is lost.

## 6. Plugin AWS credentials

Create a dedicated IAM user with the same S3 permissions JSON as above (bucket-scoped only) and one access key per device. The plugin stores the key in the plugin's `data.json` on that device.

## 7. Remote MCP server (optional)

Expose the vault to AI assistants (Claude Code, Claude Desktop, Gemini CLI) over the internet — a
single Lambda + Function URL, bearer-token auth, ~$0/month:

```bash
scripts/install/05-create-mcp-server.sh --vault <name>
```

It provisions role + function + URL + token idempotently, publishes `<prefix>mcp.json` so **every
device's plugin settings** can show how to connect (Settings → S3 Vault Sync → *AI assistants
(MCP)*), writes a per-client connect sheet to `.secrets/`, and verifies the deployment with an MCP
handshake.

Full setup + per-client instructions: **[MCP.md](MCP.md)**. Design:
[MCP Server Design.md](MCP%20Server%20Design.md); component details:
[packages/mcp-server/README.md](packages/mcp-server/README.md); script details:
[scripts/install/README.md](scripts/install/README.md).

> [!note] Upgrading an existing vault
> **Version history** reads S3 object versions directly, which needs `s3:ListBucketVersions` — a
> different IAM action from `s3:ListBucket`. Deployments created before that feature must re-run
> `scripts/install/02-create-user.sh --user <ns>` once (it is idempotent and won't touch your access
> key), or the history panel fails with AccessDenied.

## 8. Instant sync (optional)

Cuts cross-device latency from "next poll" to well under a second, and *lowers* request cost. AWS
IoT Core needs no resources created — only permissions — so this is a grant + two settings:

```bash
scripts/install/06-enable-push-notifications.sh --vault <name> [--role <git-sync OIDC role>]
```

It prints the IoT **ATS data endpoint**. (Vaults created after this feature landed already carry
the IAM grant from step 6 — the script is then only endpoint discovery plus the git-sync role. If
your operator identity lacks `iot:DescribeEndpoint`, pass `--endpoint <host>`: find it under IoT
Core → Settings → Device data endpoint.) Then:

- **each device** → plugin settings → *Instant sync (push notifications)* **on**, *IoT endpoint* =
  that host;
- **content repo** (so git-sync announces too) → `gh variable set S3_SYNC_IOT_ENDPOINT --body '<endpoint>'`.

Every writer announces the revision it just appended; subscribers run their ordinary sync cycle.
A notification is only a hint — polling continues as the safety net, so a dropped message or a
blocked WebSocket costs latency, never data. Verify with plugin logging on two devices: edit a note
on one and look for `notify: rev <n> from <device>` on the other. Behaviour, guarantees and tuning:
IMPLEMENTATION.md §4.14; rationale and rejected alternatives:
[Change Notification Design.md](Change%20Notification%20Design.md).

## 9. Backups (recommended)

The vault lives in S3, the GitHub repo, and every device — but all three are **one live-synced
failure domain**, so none is a backup (a bad merge, mass delete, or leaked key propagates to all).
Set up decoupled, versioned, off-account backups — external drive + Backblaze B2 + Google Drive via
**restic**. Design, threat model, and runbook: **[BACKUP.md](BACKUP.md)**; tooling in
`scripts/backup/` and `templates/s3-backup.yml`.

## Smoke test

1. Edit a note in Obsidian → within ~20 s: delta appears in S3 (`deltas/`), and on the next Actions run (≤4 h on the cron — trigger manually to see it now) a `s3-sync: rev N [skip ci]` commit lands in the repo.
2. Edit a file on GitHub (web UI) → workflow runs on push → plugin picks it up within one poll interval.
3. Edit the **same line** of the same note in both places between syncs → after both legs run, the file contains both versions of the line (union), no conflict markers, everywhere.

## Troubleshooting

- **412 loops in Actions log** — normal under concurrent writes (CAS retries); a problem only if it never converges.
- **`git push failed`** — branch protection; see step 4.5.
- **Plugin: "S3 LIST: 403"** — IAM user missing `s3:ListBucket` on the bucket resource (not `/*`).
- **A file keeps ping-ponging** — two devices sharing one device ID; make them unique.
- **Behind >30 days offline** — expected: one-time snapshot download (~600 KB at 20k files), then normal delta sync.
