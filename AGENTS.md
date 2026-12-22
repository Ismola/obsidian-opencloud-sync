# OpenCloud Sync

This repository is an Obsidian-only community plugin. Runtime code must work on
desktop, Android and iOS using Obsidian APIs and browser APIs. Never import Node,
Electron, filesystem or operating-system modules into the plugin bundle.

## Scope and performance

- Default policy: exactly two rules. MD, TXT, Canvas and Bases synchronize both
  ways. Other referenced attachments of any extension synchronize both ways with
  a 10 MiB download limit. Never automatically download unrelated NAS media. User upload-only
  and exclusion rules remain authoritative; removing a link never deletes assets.
- Keep compact per-directory attachment names, not full metadata for all NAS
  assets. Resolve references from cached Markdown links/embeds/frontmatter and
  changed Canvas cards/backgrounds/text. Refuse external/escaping links and ties
  between equally near missing basenames. Warm polls do not rebuild the index,
  read notes, or rewrite state. Size filters apply before GET and after receiving
  its body; uploads retain their independent direction policy.
- Filter changes on the same endpoint/root/account preserve baselines, conflicts,
  pending work and recovery barriers. Refresh metadata membership as needed;
  changing a size limit alone must not discard/rebuild the note cache.
- Large known transfers use bounded size-aware deadlines (30–300 seconds).
  Preserve immediate Pause. At default concurrency reserve capacity for core
  edits and newly referenced local uploads during attachment downloads. A
  temporary metadata observer can fetch core updates, never apply moves or
  inferred deletions; leave those to ordinary complete discovery.
- Keep a persistent directory ETag cache. An unchanged remote tree takes one
  Depth: 0 PROPFIND, not a recursive listing. Reconcile local changes from vault
  events and a startup stat comparison. Do not hash every note on every poll.
- Treat regex rules as ordered, validated policies. Excluded files must never
  be interpreted as deletions. Never traverse outside the configured remote root.
- Keep the dashboard minimal: status, actions, active progress, last sync and
  compact screen-awake control. Conflicts/errors remain visible when relevant;
  request counts, detection, policies, history and recovery belong under Details. Do not put credentials or file contents in logs.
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
- Conditional GET must request identity encoding and no-cache/no-transform.
  Keep exact strong response ETag verification, including when the NAS ignores
  GET If-Match. Never strip W/ or accept missing validators. A client-side
  validator mismatch after HTTP 200 must not be called an HTTP 412 from OpenCloud.
- Transport disconnects, truncated bodies and timeouts use sanitized typed
  connection errors. Retain and rotate per-file failures like 5xx; do not retry
  uncertain writes blindly. Listing failures remain non-authoritative.
- Track only this client's allocated UUID staging paths for bounded cleanup.
  Preserve failed cleanup across normal restarts, never scan/purge shared staging,
  and never run this write housekeeping during read-only NAS recovery. An unchanged
  failed cleanup must not trigger a whole-cache write every poll.
- A queued local deletion follows a moved resource ID. Unchanged contents may be
  deleted at the new path; edited contents require a conflict. Local choice can
  apply that deletion only with propagation enabled and a two-way rule.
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

- Remote detection belongs to `src/sync/`: SSE is a hint only, never an authority
  to mutate files. Route activations through the trigger manager, snapshot pending
  work before awaiting and retain later arrivals. Keep bounded batch completion
  promises and debounced hot-lane/checkpoint callbacks during event storms.
- Existing settings without remoteDetection migrate to fixed polling, preserving
  pollSeconds and old visibility behavior without adding focus checks. Fresh
  installs use hybrid. Never reset transfer state when changing detection mode.
- OpenCloud source disables SSE replay; do not rely on Last-Event-ID or empty IDs.
  Every connection and periodic safety timer must reconcile ETags. Unknown scope,
  including foreign-space move destinations with no source parent, needs a check.
  Never suppress another device solely because it shares an initiator ID.
- SSE uses authenticated browser streaming fetch; WebDAV retains requestUrl.
  Do not add URL credentials, Node networking, TLS bypass or CORS circumvention.
  Incompatible transports/endpoints must retain hybrid polling fallback.
- Preserve small offline local-queue checkpoints even when detection timers are
  suspended. Desktop/polling-only retain background behavior; mobile event-mode
  resume and delayed timers must recover missed changes. Release all owned fetch,
  reader, deadline, debounce and reconnect resources on teardown.

- Explicit Reset local from NAS is a persisted read-only-on-NAS recovery mode.
  Per user instruction, replace local download-capable files and permanently
  remove all local content without backups/trash, including excluded/upload-only
  and hidden files. User explicitly chose to preserve only the active Obsidian
  configuration and its ancestors. Complete discovery is required before clearing;
  persist full-reset intent in the small barrier and retain it after errors/restarts. Persist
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
  use recoverable Obsidian trash, never permanent recursive folder deletion during
  normal sync. Explicit full reset may permanently clear hidden folders only
  after checking configuration protection and physical contents.
  Preserve hidden/manual/unsynced contents during normal sync. Distinguish stale
  index retries from retained nonempty folders and persist pending folder jobs.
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

## Mixed network workload

`npm run test:network` primes 50,000 synthetic notes without link delays, then
runs eight independent engines over loopback HTTP with per-client latency,
byte-rate delays, offline windows, response loss before/after commits, truncated
bodies, 429/503, local/remote moves, creates, and subtree deletions. Assert all
injections ran, all final contents match, and warm polls read/write no local
notes/cache. CI uses 4,000 notes, 240 batch mutations and time scale 0.03.
`npm run test:network:live` runs a separate small hidden NAS fixture and deletes
it in finally; injected connection errors are not NAS failures.

`npm run test:downloads` performs a cold root import of 50,000 notes and 10,000
ignored images over real loopback HTTP, with three clients, a Brotli-transforming
proxy and an interrupted import. It never bypasses HTTP for the initial import.
`npm run test:downloads:live` uses OPENCLOUD_TUNNEL_URL, explicit public DNS and
TLS hostname validation to avoid split DNS. Mutations stay under a unique hidden
development fixture, removed in finally. Preserve the strict GET-precondition
diagnostic's nonzero result separately from the passing client assertions.

The configured NAS was observed to ignore DELETE If-Match (December 2026).
`npm run test:delete-preconditions` is a strict diagnostic that currently exits
nonzero and preserves the evidence; it is not a required passing CI test.
Keep normal DELETE per the user's instruction, fresh preflight validators and
no blind retries, but never claim atomic conditional deletion on this server.
See docs/NETWORK-SIMULATION.context.yaml and docs/TESTING.md.

## Referenced attachment workload

`npm run test:attachments` uses 50,000 notes, 4,003 attachments with real differing
body sizes (including 10 MiB boundaries), 6,000 unreferenced images and three
clients over actual loopback HTTP. It covers reference declarations, offline
restart, truncated downloads, NAS moves, policy changes preserving note state,
and create/move/delete while an attachment response is held. Native syntax is
verified separately with OCS_ATTACHMENT_FIXTURE=1 in scripts/obsidian-live.py;
the model's declared metadata is not evidence of Obsidian parsing a syntax.
