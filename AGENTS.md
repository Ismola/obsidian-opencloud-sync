# OpenCloud Sync

This repository is an Obsidian-only community plugin. Runtime code must work on
desktop, Android and iOS using Obsidian APIs and browser APIs. Never import Node,
Electron, filesystem or operating-system modules into the plugin bundle.

## Scope and performance

- Default policy: Markdown and TXT synchronize both ways; note-embedded local
  images upload only. Remote images must never be downloaded automatically.
- Keep a persistent directory ETag cache. An unchanged remote tree takes one
  Depth: 0 PROPFIND, not a recursive listing. Reconcile local changes from vault
  events and a startup stat comparison. Do not hash every note on every poll.
- Treat regex rules as ordered, validated policies. Excluded files must never
  be interpreted as deletions. Never traverse outside the configured remote root.
- Keep progress, request counts, transfers, conflicts and last successful sync
  visible in the status view. Do not put credentials or file contents in logs.
- Explorer status icons are optional and on by default. Derive them from cached
  metadata without file reads or extra NAS requests. Batch changed row updates,
  avoid whole-vault scans on progress ticks and clean up observers/icons on unload.
- Use optional OpenCloud resource IDs to correlate moves only after complete
  discovery and confirmed old-path absence. Preserve offline edits, existing
  conflicts and local destinations. Reuse directory subtrees only with matching
  resource ID and ETag; respect destination filters. Missing IDs use normal sync.
- Persist refreshed file validators in cached children and mark ancestors dirty;
  never label modified cached membership as an unchanged complete directory.
  Validate the root after a walk and bound restarts under concurrent moves.
- Defer previously synchronized two-way files during partial discovery when
  propagating deletions, so offline edits cannot recreate old moved branches.
- Retry ETag conflicts per file; never discard unrelated caches or let one hot
  file block the entire batch. Preserve deferred jobs across restarts.
- Isolate per-file HTTP 429/5xx errors, reduce actual HTTP concurrency after
  overload, share cooldowns and bound failures per cycle. Keep listing failures
  non-authoritative. Never blindly retry MOVE or DELETE after uncertain commits.
- HTTP diagnostics may include method, relative path and validated request ID;
  never include server URLs, credentials or response bodies.
- Recognize allowlisted Missing parent ID errors as server metadata failures.
  Keep affected jobs/baselines, do not infer absence from an omitted listing,
  and do not count these paths as proof of a service-wide overload.
- Distinguish local edit events from remote discovery when reusing local hashes.
  Offline checkpoints write a small pending queue, not the entire state cache.
- Screen wake locks belong only to the active, foreground sync dashboard. Release
  our own sentinel on tab changes, background, view close, disabling the option
  and plugin unload, including late async acquisitions. Do not alter global sleep
  settings or fight OS releases in a loop. Keep this independent of sync polling.

## Data integrity

- Explicit Reset local from NAS is a persisted read-only-on-NAS recovery mode.
  Per user instruction, replace local download-capable files and permanently
  remove local-only files without backups/trash. Preserve excluded/upload-only
  files and configuration. Complete discovery plus direct absent-file probes are
  required before removals; retain recovery mode after errors/restarts. Persist
  a separate small barrier before requests and remove it only after completion.
  Checkpoint by elapsed time, not whole-cache writes per recovered file.
- Conflict refresh reads targeted paths without invalidating the directory cache
  or running ordinary reconciliation. Stale choices update snapshots for review;
  the next explicit choice can resolve stable versions. Bulk refresh is bounded,
  preserves failed snapshots and commits before cleaning replaced copies.

- Preserve both versions on conflicting edits. Check local content again before
  applying downloads. Do not advance the synchronization baseline after errors.
- Bulk conflict choices snapshot current paths, respect per-file version/rule
  checks and configured concurrency, and leave failed/changed files unresolved.
  Persist completed chunks before cleaning copies; never write the entire cache
  or scan the entire conflict folder after every file. Pause retains partial work.
- Failure notices are brief, optional and silent in the active dashboard or
  background. Deduplicate incidents and detect stalled retry queues without new
  timers, network requests or vault scans. Never open the dashboard automatically.
- An incomplete listing, network error or invalid response must never imply
  deletion. Deletion propagation is opt-in and guarded.
- Bulk remote deletion limits are user-configurable and default to 0 (unlimited),
  including upgrades. Changing this limit must preserve the synchronization cache.
- Remote note deletion uses normal WebDAV DELETE; OpenCloud manages retention.
  After remote moves/deletions, prune only known synced local folders confirmed
  absent remotely, after complete discovery. Check vault and physical contents;
  use recoverable Obsidian trash, never permanent recursive folder deletion.
  Preserve hidden/manual/unsynced contents and persist failed folder checks.
  Invalidate all missing upload ancestors after HTTP 409, without clearing the
  remote tree. Show pending paths and retry reasons without extra I/O.
  Clean resolved conflict copies and empty generated folders, preserving pending
  conflicts, manual files and binary backups. Persist resolution before cleanup.
- Test new files, offline edits, restarts, conflicts, ignored images, TXT,
  malformed listings, cache recovery and large unchanged trees.
- Credentials belong only in the ignored local `.env` and the Obsidian keychain.
  `.env.example` must contain fake values only. Scan staged and release files
  for local credentials before every public push or release.

## Commands and publication

- `npm ci`, `npm run check`, `npm test`, `npm run build`.
- `npm run test:live` uses a dedicated remote folder, reads ignored `.env`, and
  must never change a real vault or any remote path outside that test folder.
- Record observed performance with the fixture size, platform and limitations.
- `npm run test:stress` tests indexed synthetic WebDAV with independent clients.
- `npm run test:recovery:live` uses a hidden unique NAS folder and injects HTTP
  failures around real I/O. Distinguish these injected errors from real NAS 5xx.
  Live stress uses `scripts/live-stress.ts` and hidden unique NAS test folders;
  never load-test or mutate a production directory. Keep live and synthetic
  results distinct, and report failed latency gates without masking them.
- Release tags must exactly match `manifest.json` versions (no `v` prefix).
- Attach `main.js`, `manifest.json`, `styles.css` to each GitHub release.
- Do not claim Android/iOS hardware testing without actually running on them.
- Community-directory submission is separate from publishing a GitHub release.

## Saved WebDAV checks

Use `node scripts/api-checks.mjs` to rerun the saved Postman collection. Keep
credentials in ignored `.env`, disable cloud event reporting, and never publish
raw credential-bearing request captures. These are client contract checks; this
repository does not expose or deploy an HTTP service.

## Move workloads

`npm run test:moves` defaults to 100,000 synthetic notes and six clients, with
complex Unicode paths, ignored assets, offline restarts and concurrent moves
and edits. CI sets 4,000 notes and three clients. Never present these timings as
NAS or phone measurements. `npm run test:nas-layout` performs read-only production
PROPFIND inventory and writes actual names only to ignored `.private/` files.
`MOVE_SEED_ONLY=1 npm run test:moves:live` creates anonymous synthetic copies of
that shape in a unique hidden test folder; `npm run test:moves:live` tests and
removes that fixture. Never publish actual NAS paths or contents.
