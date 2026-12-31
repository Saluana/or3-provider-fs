# or3-provider-fs

Filesystem storage provider for [OR3 Chat](https://github.com/or3-chat/or3-chat) — local-disk blob storage via signed tokens.

Requires **Node.js 24.22.1 or newer on the 24.x line**, matching OR3 Chat. Development and CI pin **24.22.1** in `.node-version`.

## 0.0.22 release notes

**Check your signing key before upgrading.** Startup now stops if `OR3_STORAGE_FS_TOKEN_SECRET` has fewer than 32 characters, repeats a few characters, or is a documentation placeholder. Keys from the wizard, managed Cloud or `openssl rand` work unchanged.

Each upload reservation allows one active transfer, and verified uploads stay charged to storage even if they are never committed. Legacy MD5 uploads can create a file but never replace one. Upload URLs issued before the upgrade stop working, so clients must request new ones.

## What It Does

Registers a `StorageGatewayAdapter` (ID: `fs`) that stores uploaded files on the local filesystem. The existing client `FileTransferQueue` works unchanged — presign endpoints return signed internal URLs that the upload/download handlers verify.

**This is a storage-only provider.** It does not provide auth or sync. Pair it with `or3-provider-basic-auth` + `or3-provider-sqlite` or `or3-provider-convex` (or Clerk + Convex) for a complete stack.

The host can queue small originals offline after loading the workspace's file
settings in the current app session. Filesystem uploads resume on reconnect and
still enforce the server's current policy.

An internal [immutable-generation protocol](docs/immutable-generations.md) and real
SQLite/filesystem race-test lane are available for development qualification.
Cleanup is disabled by default and legacy paths are retained. The filesystem
reclamation operation replays durable claims and processes bounded candidate
pages. The Linux adapter's opt-in registration is described below; both manual
cleanup and the optional retention scheduler use the same canonical coordinator
and filesystem remover. Installed registration qualification is tracked in the
host's admin-customer-operations plan.
Run the paired lane on Linux with `bun --bun run test:generations:sqlite`, with
`../or3-provider-sqlite` and its dependencies present. The lane requires Bun SQLite
and Linux descriptor-pinned directory operations; macOS cannot qualify deletion.
The orchestration-only integration test runs on macOS with Bun and SQLite:
`bun --bun run test:generations:sqlite -- integration/fs-reclamation-operation.test.ts`.
An unavailable platform or missing checkout is a failure, never successful qualification.

The adapter only registers when auth and storage are enabled and `fs` is the active storage provider (e.g. `SSR_AUTH_ENABLED=true`, `OR3_STORAGE_ENABLED=true`, `NUXT_PUBLIC_STORAGE_PROVIDER=fs`). Otherwise registration is skipped with a startup warning.

## Install

```bash
bun add or3-provider-fs
```

Add to `nuxt.config.ts`:

```ts
export default defineNuxtConfig({
  modules: [
    'or3-provider-fs/nuxt',
    // ... other providers
  ],
});
```

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `OR3_STORAGE_FS_ROOT` | **Yes** | — | Absolute path to the storage root directory |
| `OR3_STORAGE_FS_TOKEN_SECRET` | **Yes** | — | HMAC secret for signing transfer URLs. A random value of at least 32 characters |
| `OR3_STORAGE_FS_URL_TTL_SECONDS` | No | `900` | Token / presigned URL lifetime in seconds (maximum 3600) |
| `OR3_STRICT_CONFIG` | No | — | Accepted for compatibility with host config. Fs config validation is fail-fast whenever the fs provider is active — missing or invalid required values abort startup in any mode |

Generate the token secret once with a cryptographically secure random source and store it in your secret manager:

```bash
openssl rand -hex 32
```

**Check your key before upgrading.** Earlier versions only warned about a short key. Startup now stops if the key has fewer than 32 characters, repeats a few characters, or is a `replace-with-...` placeholder. Keys from the wizard, managed Cloud or `openssl rand` work unchanged.

Use the same value on every provider instance that must accept the same presigned URLs. To rotate the key, deploy a newly generated value to all instances and restart them together. Rotation invalidates every outstanding presigned URL, so clients must request new URLs afterward.

## How It Works

```
Client (FileTransferQueue)
  │
  ├─ POST /api/storage/presign-upload   ──► FsStorageGatewayAdapter.presignUpload()
  │   returns signed URL:                     signs JWT with op/ws/hash/size/mime
  │   /api/storage/fs/upload?token=...
  │
  ├─ PUT  /api/storage/fs/upload?token=...  ──► upload.put.ts
  │   verifies token + hash digest, atomic     temp file → rename
  │   write                                    returns { ok, storage_id }
  │
  ├─ POST /api/storage/presign-download  ──► FsStorageGatewayAdapter.presignDownload()
  │   returns signed URL:                     signs JWT with op/ws/hash
  │   /api/storage/fs/download?token=...
  │
  └─ GET  /api/storage/fs/download?token=... ──► download.get.ts
      verifies token, streams file               createReadStream → sendStream
```

### File Layout on Disk

```
$OR3_STORAGE_FS_ROOT/
  workspaces/
    <workspaceId>/
      sha256_<hex>      ← content-addressed blob (md5_<hex> for md5: hashes)
      sha256_<hex>.meta.json  ← upload commit sidecar
```

### Security

- **Path traversal prevention**: workspace IDs are validated against `[a-zA-Z0-9_-]+`; hashes must be canonical `sha256:<hex>` or `md5:<hex>` forms and are normalized to safe file keys.
- **Short-lived tokens**: presigned URLs expire after `OR3_STORAGE_FS_URL_TTL_SECONDS` (default 15 min, maximum 1 hour).
- **Upload retries**: one active transfer per reservation (or signed URL without reservations). A concurrent PUT returns 409. Completion, failure and disconnect release the claim. After a worker crash, request a fresh reservation and URL. Interrupted temporary files and claims can remain on disk.
- **Operation scope**: upload tokens can't be used for download and vice versa.
- **User scope**: each transfer checks the token subject, active workspace, and current membership before opening the file or reading the upload body.
- **Committed downloads**: the host endpoint requires live canonical workspace metadata; this adapter additionally requires both the blob and its `.meta.json` commit sidecar. Pending or soft-deleted files return not found.
- **Atomic writes**: files are written to a temp path first, then renamed to prevent partial-upload corruption.
- **Legacy MD5 uploads create only**: restoring an older backup can still upload MD5-named files, but an existing one is never replaced. MD5 is not collision resistant, so a retry succeeds only when the stored bytes match by SHA-256; otherwise it returns 409. This step needs a filesystem with hard links.
- **Integrity checks**: uploads are size-capped by the token's `size_bytes` claim (413) and the stream is verified against the claimed hash before rename (400 `Hash mismatch`).
- **Empty files**: a zero-byte upload is valid when its token claims size `0` and the empty-body hash.
- **MIME enforcement**: when the token carries a `mime_type` claim, the upload `Content-Type` must match it (415).
- **Safe downloads**: generic or active content is returned as an `application/octet-stream` attachment with `X-Content-Type-Options: nosniff`; only supported raster images and PDFs may remain inline.
- **Symlink-safe downloads**: downloads resolve the real path and open with `O_NOFOLLOW`, rejecting anything that escapes the storage root.
- **Resumable downloads**: authenticated legacy downloads support one byte range, strong ETags and `If-Range`, with complete responses for older clients. Every request rechecks workspace access and remains `private, no-store`.
- **Chat originals**: the optional server-only chat read requires the same workspace authorization, exact filesystem identity and committed sidecar. The host verifies canonical live metadata, content size and hash before dispatch.

## Browser cache and workspace backups

The host’s admin dashboard controls per-workspace upload and browser-cache limits. Large selected files can upload directly through this provider without IndexedDB persistence. Cache cleanup removes only verified redundant browser bytes; filesystem originals and commit sidecars are unaffected. Unknown local originals and unfinished uploads remain protected.

The host’s Cloud workspace export streams a consistent canonical snapshot plus original binary files from this provider into `.or3cloud`. Restore verifies the archive and creates a fresh workspace through the existing upload reservation/commit and sync contracts. Operator deployment backups remain separate; see below for filesystem backup requirements.

## Backup

The storage root is a plain directory tree. Back it up with any tool:

```bash
rsync -a "$OR3_STORAGE_FS_ROOT" /backup/or3-storage/
```

Committed blobs create `.meta.json` sidecars. Include those files in backups.

Enrolled immutable generations also bind their payload directories to filesystem identities. A raw copy changes those identities. The managed Cloud restore path authenticates the backup, validates canonical records and payload hashes, and rebinds directory identities offline before startup. Runtime substitution checks remain enabled; this does not qualify or activate cleanup.

## Deletion and Garbage Collection Safety

Physical deletion is disabled until a provider-owned protocol can coordinate
filesystem unlink with canonical sync writes. Existing blobs or commit sidecars
return HTTP 503; an already absent object is an idempotent success. GC returns
`{ deleted_count: 0, status: "disabled", reason: "deletion_coordination_required" }`
without deleting bytes or querying canonical state. Logical Trash/removal retains
the original bytes. Independent canonical scans cannot prevent a concurrent
restore or reference write.

The provider admin action `storage.gc` reports this disabled status for every sync
backend; canonical read support does not enable physical deletion.

## Usage Accounting

OR3 Chat's admin Overview and Operations pages explain retained Trash files with
the informational notice **Deleted files still use storage**. **View storage
usage** opens the workspace chooser immediately in Operations when the provider
supports it, from either notice. Select a workspace to inspect; canceling the
chooser does not run the action and you can reopen it from the same notice.
Results are brought into view, receive keyboard focus, name the selected workspace,
and preserve scan limits and uncertainty. The notice's
**Technical details** retains the provider diagnostic. No setting enables
permanent cleanup, and this action does not empty Trash.

The result summary shows readable active-file and Trash sizes from metadata,
observed workspace file sizes on disk (including Trash and supporting files), and
available space on the shared server filesystem. Unknown totals are omitted with
a clear message; partial disk totals are labeled. **Show JSON** starts collapsed
and exposes the full response, including completion flags and warnings.

Under **Operations → Maintenance**, **File cleanup status** (`storage.gc`)
explains that permanent cleanup is unavailable and the check does not delete
files. Card descriptions wrap fully, including on narrow screens.

The **Storage usage** action (`storage.usage`) reports
logical active/deleted metadata and upload reservations separately from observed
filesystem bytes. It distinguishes active blobs, retained deleted blobs, incomplete
transfers, sidecars, and unclassified files. Allocation deduplicates hard-linked
inodes; volume totals describe the containing filesystem, not workspace quota.
It never deletes bytes or returns deletion candidates.

The result has `consistency: "non_atomic_observation"`, start/end timestamps,
completion flags, and warnings. Canonical totals become `null` when unavailable,
malformed, or incomplete. Deleted metadata with unknown size also stays `null`.
Retained accounting requires sync capability `retainedStorageMetadata: 'v1'`;
older providers are not probed for unsupported queries. Blob classification requires
matching canonical filesystem storage IDs. Missing legacy IDs, IDs for another
provider/workspace, and ambiguous ownership stay unclassified with warnings. Filesystem totals are observed values even when the scan is
partial; inspect `filesystem.complete` before interpreting them as a full scan.

Each canonical view is bounded to 100 pages of at most 250 records. The directory
scan is bounded to 10,000 entries; an action payload `limit` can lower that bound.
No recursion or symlink traversal is performed. Directory metadata, databases,
and other workspaces are outside the file totals.

## Upload Quota Reservations

When the sync provider supports both `reserveUploadIntent` and
`consumeUploadIntent`, presigning reserves bytes atomically and returns an
`intentId`; pass it back to the host commit endpoint as `intent_id`. The signed
upload binds that intent to the workspace, hash, MIME type, and exact size. After
verifying the body, upload consumes the reservation before publishing the final
object path, so completed bytes remain charged even when commit is omitted.
A verified upload is staged in one private `<hash>.tmp-publication` directory per
object before consumption. If the final rename or link fails, the retained
bytes stay there, inaccessible to downloads. Retry PUT or commit after fixing
the filesystem problem. After token expiry, presign again and upload the same
bytes. A fresh PUT verifies the staged content before reusing it, even when a
crash left an expired transfer claim. Do not delete these staging directories.
Commit idempotently consumes the same tuple before writing the sidecar. Exact
intent consumption can be retried after publication or a failed sidecar write
with the matching current sync provider. Reservations abandoned before a verified
upload expire; after expiry, re-presign and upload with a fresh reservation.
Signing failures release reservations when cancellation is supported.

A configured hard workspace quota fails with HTTP 503 if the sync provider lacks
the complete reservation/consumption pair. Without a quota, older sync providers
can still use the original upload/commit flow. With an updated SQLite or Convex sync backend, the storage adapter delegates
`atomicUploadQuota: 'retained-v1'`: committed hashes remain charged after Trash,
logical deletion and intent expiry. Same-hash restores do not double-charge.
The host can skip its catalog preflight only with that capability. Configure
`OR3_STORAGE_WORKSPACE_QUOTA_BYTES` explicitly; the existing default is unlimited.
Legacy-file cleanup remains disabled. Interrupted temporary writes and legacy
unclassified files can exist outside admission accounting; successfully verified
quota-backed uploads cannot enter the final object namespace without a retained
charge.

## Development

```bash
bun run test        # Run tests
bun run lint        # ESLint
bun run type-check  # TypeScript check
bun run build       # Build nuxt module
```

After changing imports from the OR3 Chat host, regenerate the release-only
`src/shims/or3-chat-contract.ts` fixture with `bun run provider-host-contracts`
from the sibling `or3-chat` checkout. CI compares the committed fixture with the
generator from its pinned host revision before qualification and publication.

## Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| `Missing OR3_STORAGE_FS_TOKEN_SECRET` | Env var not set | Generate and set the token secret above |
| `OR3_STORAGE_FS_TOKEN_SECRET must be a random value...` | Secret is too short, repetitive or a placeholder | Generate a new secret with the command above, rotate all instances, and re-presign outstanding transfers |
| `Storage root not configured` | `OR3_STORAGE_FS_ROOT` missing | Set to an absolute path |
| `EACCES` / permission denied | Process can't write to root | `chmod`/`chown` the storage directory |
| `Invalid or expired token` | Token expired or tampered | Client should re-presign; check clocks |
| `Invalid operation token` (403) | Upload token used for download (or vice versa) | Re-presign with the correct operation |
| `Payload too large` (413) | Upload body exceeds `size_bytes` claim | Check file size before upload |
| `Hash mismatch` (400) | Uploaded bytes don't match the claimed hash | Re-hash the file and re-presign |
| `Content type mismatch` (415) | Upload `Content-Type` differs from the token's `mime_type` | Send the declared `Content-Type` |
| `Storage root must be absolute` | `OR3_STORAGE_FS_ROOT` is a relative path | Set an absolute path |

## Compatibility

Works with any auth/sync provider combo. Tested against `or3-provider-basic-auth` + `or3-provider-sqlite` and `or3-provider-clerk` + `or3-provider-convex` stacks.


### Testing local changes in OR3 Chat

With this repository beside `or3-chat`, run `bun install` here once, then
`bun run dev:ssr` from Chat. Chat's dev wrapper rebuilds the local provider and
prints its selected path; restart it after provider edits. Missing repositories
or failed builds fall back to installed packages with a warning.
`OR3_LOCAL_PROVIDERS=false` disables local selection. Production builds use the
installed package, so local development does not publish these changes.

Manual runs of **Publish npm package** qualify the selected revision. To
publish the qualified tarball, push a `v<version>` tag matching `package.json`.

## Browser cache redundancy proofs

When presign-download requests `verify_content: true`, the adapter securely opens
the exact committed original with the existing no-symlink checks and streams its
SHA-256 on the server. An exact match returns `verifiedContent: { hash, sizeBytes }`
with the canonical storage ID. The browser can release a redundant cached copy
without transferring the original again. Corruption returns an error and keeps
the local copy. Normal presigning avoids this hash pass; authorization and
physical deletion restrictions are unchanged.

### Dormant generation transfers

Default-disabled, unregistered upload/download/recovery factories are described in [the immutable-generation protocol](docs/immutable-generations.md). The cleanup opt-in below does not activate those transfer routes. The experimental generation-aware observer is separate from the existing `storage.usage` admin response.

### Opt-in enrolled-generation cleanup

On Linux, the SQLite/filesystem pairing exposes managed-generation cleanup only when `OR3_STORAGE_FS_CLEANUP_NAMESPACE_ID` names the existing filesystem namespace UUID and SQLite runs with `OR3_SQLITE_PRAGMA_SYNCHRONOUS=FULL` (or `EXTRA`). The namespace must already have been provisioned by the generation protocol; this setting neither provisions it nor enrolls legacy files. It does not change normal upload/download routing. Leave the namespace setting unset to keep cleanup unavailable. D1 and other unsupported drivers remain unavailable.

Manual admin cleanup rechecks canonical eligibility and uses the installed filesystem remover. Optional `OR3_STORAGE_RETENTION_WORKSPACES` selects explicit workspace IDs for the same audited primitive, with seven-day retention and at most 25 examined generations per hourly turn. Changing these environment settings requires a managed restart. Defaults remain disabled. Use the repaired managed backup/restore path for enrolled data; raw file copying is not a supported restore.

## Workspace signup templates

Published workspace template images are kept in a separate private `template-media` namespace. The OR3 host checks publication status before serving an image.
