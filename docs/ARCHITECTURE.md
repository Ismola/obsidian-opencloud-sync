# Synchronization architecture

Version 0.1.18 introduces hybrid detection on top of the existing 0.1.17
transfer engine. It does not change the remote format, file rules, ETag cache,
conflict representation. Version 0.1.19 updates folder cleanup and explicit-reset
semantics as described below.

## Previous architecture and reusable components

`main.ts` started synchronization on layout readiness, debounced vault/metadata
changes, foreground visibility, online/offline transitions and manual commands.
One timer ran after checks: normally `pollSeconds`, with a separate bounded error
backoff. `syncNow()` called `engine.sync()`; if already active, that method joined
the existing promise. It could notify the existing local priority lanes, but did
not guarantee a fresh remote scan after an activation received mid-cycle.
Ordinary polling eventually recovered such remote changes.

`SyncEngine` owns one active operation, including conflict resolution and recovery.
Local dirty paths have revisions, which prevent acknowledging an edit received
while transferring an older revision. Hashes can be reused only when the local
stat and revision permit it. Newly changed notes and referenced local attachments
already have bounded priority lanes during attachment batches. A temporary core
metadata observer remains active during those batches; it does not infer moves
or deletions. This existing transfer-time observer is distinct from idle detection.

`RemoteTree` checks the root ETag with Depth 0. Unchanged trees take one request.
Changed branches use cached directory ETags and Depth 1 listings, in resumable
32-directory batches. A final root validation and bounded restarts handle moves
made during discovery. Only complete discovery authorizes absence. OpenCloud
resource IDs correlate moves and permit reuse of intact directory subtrees.

`DavClient` owns conditional operations, exact download-validator verification,
concurrency slots, shared overload cooldown, bounded retries, cancellation,
staging cleanup and size-aware deadlines. The tested NAS ignores conditional
GET/DELETE in some cases; the existing independent GET verification and deletion
limitations still apply. This change does not strengthen the server's guarantees.

`ObsidianVault` owns atomic text processing, binary backups, local stat/read/write,
reference metadata, moves and recoverable folder removal. Conflicting edits keep
both versions. Conflict refresh/bulk choices and NAS-authoritative local recovery
retain their existing barriers and persisted state.

## Resulting architecture

```mermaid
flowchart TD
    OC[OpenCloud: built-in SSE and WebDAV]
    OC -->|authenticated fetch stream| SSE[SseListener: framing, connection, backoff]
    SSE --> FILTER[RemoteEventFilter: validate, scope, safe dedup]
    FILTER -->|possible changes only| TM[SyncTriggerManager]
    POLL[Fixed or adaptive fallback polling] --> TM
    REC[Periodic ETag reconciliation] --> TM
    LOCAL[Local vault events] --> TM
    LIFE[Startup, connectivity, resume, focus, manual] --> TM
    TM -->|serialized checks and retained follow-up batch| ENGINE[Existing SyncEngine]
    ENGINE --> DAV[DavClient: guarded transfers]
    ENGINE --> VAULT[ObsidianVault]
    ENGINE --> CACHE[State, directory ETags, resource IDs, conflicts]
    DAV <-->|WebDAV| OC
    TM --> STATUS[Existing dashboard and status bar]
    SSE --> STATUS
```

`src/sync/config.ts` defines settings, validation, a clock interface and adaptive
activity intervals. Error cooldown is separate from idle adaptation.

`src/sync/sse.ts` implements bounded WHATWG framing, streaming UTF-8 decoding,
connection classification, abort/cancel, retry and jitter. It does no vault or
WebDAV operations. `requestUrl()` remains the WebDAV transport. The app token
comes from the existing secret storage; shared UTF-8 Basic encoding is used for
both transports. Credentials never appear in an SSE URL.

`src/sync/events.ts` validates JSON hints and uses cached resource identities.
It never trusts an event as authority to modify or delete a file. Other-space
content events and known non-content events can be ignored. Foreign `item-moved`
events still check ETags: OpenCloud reports the destination space without the
old parent, so the source could have been this vault. Unknown scope performs an
incremental root check. A known identical content validator is deduplicated only
with matching cached parent identity; moves are not deduplicated by ETag.
SSE IDs are not used as globally unique identifiers. The recent content-hint
cache is bounded to 512 entries and two-second comparisons. Initiator ID is never
used to ignore another device using the same account.

`src/sync/triggers.ts` owns activation and timing. It takes a snapshot of pending
trigger kinds before awaiting the engine. New triggers enter a separate pending
batch and cause a later check. There is at most one engine execution and at most
one shared completion promise per active/pending batch. Event storms do not
allocate a promise per notification. Local hot-lane notifications are debounced
and bounded independently, rather than rescanning dirty work per keystroke.
Ordinary local edits use the configured delay; remote bursts use 250 ms, with a
maximum grouping wait of two seconds. Manual and lifecycle requests can expedite
a batch. A failed automatic check respects its error cooldown; explicit manual
sync may retry immediately. Unfinished conditional work retains normal retry
cadence instead of being relabeled as an outage.

The host waits for `engine.flush()` before a fresh check, including when conflict
resolution/recovery owns the engine. SSE cannot run a second reconciliation in
parallel with those operations. No rewrite of `engine.ts` or `tree.ts` is required.

## Lifecycle, delivery and recovery

Each SSE connection triggers reconciliation because inspected OpenCloud versions
disable replay. Independent safety checks remain scheduled even if no events
arrive. Hybrid polls while SSE is unavailable; realtime does not enable frequent
fallback polling, but preserves safety checks, manual/local work and queued-job
retries. Polling-only opens no stream.

Mobile backgrounding in event modes stops detection timers and the owned SSE
connection, while keeping queued triggers and engine work. Desktop and polling-only
retain their previous background behavior. Foreground resume, connectivity and delayed-timer
wakeups recheck state and reopen SSE as appropriate. Pending local edits remain
owned by the existing persisted queue/stat comparison. Unload/configuration
changes cancel timers, pending readers, fetch and reconnect callbacks; stale
async completions cannot create a new connection or mutate the new instance.
No promise is made about OS-suspended background execution.

Offline/background local changes still debounce the existing small queue
checkpoint without starting network work. This is separate from canceled polling
timers, preserving same-stat edits across ordinary reloads. Legacy settings do
not add a new focus activation; the focus option defaults on only for fresh setups.

See [SSE configuration, compatibility and diagnosis](SSE.md),
[testing](TESTING.md) and [performance](PERFORMANCE.md).

## Folder cleanup and explicit fresh reset (0.1.19)

The local folder adapter returns removed, retained-nonempty or retry. A physical
empty folder with stale/missing index objects retains its queued path. Parents
wait for pending descendants; retries survive restart. A one-time cache marker
requeues known managed orphans from earlier versions. Unknown/manual/hidden
contents remain protected during ordinary sync.

A new reset starts with persisted `fresh` intent, complete remote discovery,
then a persisted `clearing` phase. Physical traversal permanently removes every
local item except active Obsidian configuration and its ancestors. After clearing,
old baselines/conflicts/reference selection are reset and guarded remote downloads
rebuild the vault. Completion prunes offline arrivals while keeping restored
files, without downloading finished work again. The small independent recovery
marker includes fresh intent so a corrupt main cache cannot resume ordinary
uploads. Older selective recovery states remain selective until a new explicit
reset is confirmed. No server mutation is issued while recovery is active.
