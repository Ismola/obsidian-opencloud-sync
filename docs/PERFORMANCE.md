# Large vaults, concurrent clients and recovery

## Folder cleanup and fresh reset in 0.1.19

The [50,000-note/two-client workload](../artifacts/stress-folder-reset-0.1.19.json)
reaches the rebuilt state in 97.4 seconds, including fixture priming and an
interrupted download/restart.
The complete workload takes 103.7 seconds and peaks at 1,626 MiB aggregate Node
RSS, including server, both vaults and saved state. It removes 5,000 orphan folders
per client and injects 8,756 delayed-index retries across six complex moved roots.
Final unchanged checks use one request, zero local reads and zero state writes.
These are loopback/in-memory measurements, not iPhone or NAS capacity results.

Normal cleanup retains retryable paths when physical emptiness disagrees with
the visible index. Previously managed orphans are repaired once per cache version;
this adds no vault walk or requests to subsequent unchanged checks. Permanent
full-content deletion is exclusive to explicit reset, after complete remote
discovery. Full reset traverses local physical contents during clearing and
completion; a set of retained ancestors avoids scanning every kept file per
folder. Completed downloads survive ordinary recovery restarts.

## Hybrid detection in 0.1.18

The [50,000-note run](../artifacts/stress-hybrid-50000.json) passed with three
independent clients over real loopback WebDAV and SSE. Its complex folder shape
uses the same synthetic large-vault generator as the existing move workload.
The complete run took **116.1 seconds**, including **62.6 seconds** for three cold
imports and deliberate waits for failure/reconnection and safety reconciliation.
The aggregate Node peak RSS was **1,751 MiB**, covering the fixture server, three
in-memory vaults, caches and tests; it is not an individual device memory budget.
Client latency profiles in this workload are scaled to 0/1/2 ms. The separate
eight-client mixed-network regression exercises stronger delays, byte-rate
limits and disconnections; these numbers are not NAS/mobile throughput claims.

All three final unchanged checks used **one WebDAV request, zero local reads and
zero state writes**. All three connected clients made **zero WebDAV requests**
during the measured three-second idle window. That short real-time sample does
not establish a 24-hour hardware measurement. A separate deterministic run of
the actual coordinator, over a virtual quiet day excluding startup, counted
43,200 two-second polling checks versus 288 five-minute hybrid reconciliations:
**99.33% fewer idle checks** under those modeled conditions. Connections, remote
events, transfers, focus/resume, retries and reconnect checks add work in practice.

SSE messages never contain transfer instructions. Accepted events coalesce for
250 ms (maximum grouping wait two seconds) before ordinary incremental ETag
reconciliation. A running batch snapshots its triggers and retains new arrivals
for a later batch. Two shared completion promises bound storm memory; local hot
lanes and offline checkpoints debounce separately rather than rescanning/writing
per event. The resource-ID event index refreshes only after a changed root ETag.
The workload rejected 1,000 foreign-space events per client without WebDAV work;
ambiguous cross-space moves still check the root to protect correctness.

While connected, normal frequent polling stops. Existing transfer-time core
metadata observation remains during large attachment downloads, as do pending
job retries and independent safety reconciliations. A server without streaming
support uses hybrid fallback; it does not receive the modeled quiet-SSE savings.
Adaptive fallback expands idle checks from 2 to 60 seconds and returns to the
minimum with activity, independently of error cooldown/backoff.

The [native Linux/NAS check](../artifacts/obsidian-hybrid.json) verifies real
stream delivery, an idle five-second window without WebDAV traffic, automatic
fallback/reconnection and actual safety-timer recovery. Quiet connections on this
path sometimes delayed their first readable headers; the test uses an isolated
synthetic mutation to stimulate delivery. No production keepalive configuration
was changed, and buffering/CORS/proxy differences remain deployment-specific.

## Referenced attachments without delaying notes in 0.1.16

Missing attachment references resolve against compact per-directory names.
Metadata for selected files is fetched per job, so a failing asset cannot block
unrelated notes. Unselected media bodies are not downloaded; previously synced
assets retain their baselines when unlinked. Warm unchanged polls do not rebuild
the reference index, read notes/Canvas files or write state.

Native testing exposed a fixed 30-second deadline failing valid 10 MiB downloads.
Known transfer sizes now receive bounded 30–300 second deadlines; Pause still
interrupts immediately. The download cap is checked before GET and again against
the received body. Size changes preserve the note cache and baseline history.

At default concurrency, two slots serve existing referenced attachments, with
bounded separate hot lanes for core edits and newly changed local attachments.
A temporary metadata observer during attachment transfers can reconcile present
core files. Resource-ID moves and inferred deletions wait for the next complete
ordinary discovery. This avoids stranding offline edits at an old moved path.
Hot paths are coalesced by revision, not read/scanned on every progress update.

The three-client HTTP workload cold-imports 50,000 notes, 4,003 actual variable-size
assets and 6,000 unreferenced images in 5,065 folders. It then exercises truncated
bodies, disconnections, offline restart and folder moves, plus creates/moves/
deletions while an attachment response is held. Newly created notes arrive before
that response is released. Every warm client still uses **one request, zero local
reads, zero reference reads and zero state writes**.

Timing and peak RSS are recorded in the [run report](../artifacts/stress-attachments-0.1.16.json).
RSS includes the server and all three in-memory vaults in one Node process;
these numbers are not phone memory or NAS throughput measurements. Native
metadata parsing, byte equality, ordinary notes, conflicts, deletions and moves
are checked separately in [Obsidian](../artifacts/obsidian-attachments.json).

## Cold root imports and Cloudflare in 0.1.15

The [cold HTTP import](../artifacts/stress-downloads-0.1.15.json) completes
50,000 notes in 4,432 folders for three independent clients, with 10,000 excluded
images. All discovery/download traffic uses real loopback HTTP, including the
initial imports. A transforming proxy first demonstrates a weak response ETag;
an interrupted client resumes after 120 notes. Every final note's bytes match,
with no conflicts/pending jobs. The observed complete run takes 95.6 seconds;
its 1,532 MiB peak RSS covers the fixture server and all three in-memory vaults.

Downloads request untransformed, identity-encoded bytes so that GET preserves
the strong ETag returned by PROPFIND. This adds **no metadata request or fallback
download per healthy file**. It trades CDN transfer compression for reliable
byte-level version validation; large textual notes may transfer more bytes.
Warm checks remain one root metadata request and zero note reads/cache writes.

The separate [real public tunnel fixture](../artifacts/live-downloads-0.1.15.json)
validates 96 notes/three clients through Cloudflare, with exact strong GET ETags,
an interrupted import and a conditional update. This is Node integration testing,
not iPad hardware testing. See [validator evidence and limitations](TESTING.md#cloudflare-download-validators-in-0115).

## Mixed operations on eight unequal links in 0.1.14

The new [network workload](../artifacts/stress-network-0.1.14.json) starts with
50,000 MD/TXT notes, 20,000 ignored assets and eight independent vaults/caches.
After a direct-transport initial prime, requests traverse loopback HTTP. Profiles
include fast/wifi/slow links, a disconnected client, flapping connectivity and
lost write acknowledgements, with 1–80 ms latency and byte-rate delays down to
256 KiB/s. Creation, deletion and movement overlap with discovery. A 2,000-note
nested batch is moved and half its area subtrees are deleted while a client is
offline. Every remaining note's bytes and every obsolete path are checked on all
clients after convergence. Separate injection counters prove the configured
truncated-body, overload and ambiguous-commit cases ran.

Two defects were reproduced and fixed: an offline deletion was forgotten when
its resource moved, and an interrupted staging PUT left a temporary NAS file.
Pending deletions now follow the baseline's resource ID. Changed contents remain
a conflict and local choice can apply the deletion. Only this client's tracked
UUID staging paths are cleaned with fresh validators; failed cleanup persists
across normal restarts. It adds no shared-directory scans or per-upload cache
writes. Successful creations add no extra cleanup requests. Unchanged failed
cleanup likewise does not force a full state write on each poll. An abrupt crash
before the normal checkpoint, or a server commit delayed beyond the test windows,
is not established to be free of temporary orphans.

Connection errors now use the same per-file queue retention and failure budget
as transient server errors. One broken GET no longer aborts the remaining batch;
a wider outage still stops scheduling rather than flooding the link. Transport
messages are sanitized, with only method and relative path exposed. Pause releases
a hung response immediately, even though Obsidian cannot abort the underlying I/O.
Ordinary unchanged polls retain one request, zero local reads and zero state writes.

The separate [100,000-note move report](../artifacts/stress-moves-0.1.14.json)
retains four requests and zero GETs for an intact whole-tree move per client.
[Real NAS integration](../artifacts/live-network-0.1.14.json) and
[desktop Obsidian](../artifacts/obsidian-network.json) validate the changed paths
separately. The loopback fixture measures client behavior under injected delays;
its timings and aggregate memory are not NAS capacity or per-phone measurements.
The NAS's observed non-atomic DELETE limitation is documented in [TESTING.md](TESTING.md#delete-precondition-limitation-observed-in-0114).

## Complex NAS moves and offline restarts in 0.1.13

The new move workload uses **100,000 MD/TXT notes, six independent clients,
20,000 ignored assets, 5,740 initial folders and paths up to 11 folder levels**.
It includes Unicode names, projects, journals, archives, frontmatter and links.
It verifies two complete vault moves, a disconnected client with 32 offline
edits, four real content conflicts, restart from persisted state, 12 repeated
populated-project moves, and another 12 moves during 1,800 new-note downloads.
Sixty remote edits race conditional GETs in that last stage, producing genuine
simulated HTTP 412 responses. Clients converge without orphan notes; the four
intended offline conflicts preserve both versions at their new locations.

An intact 100,000-note tree move requires **four metadata requests and zero
GETs per client**. It renames existing local notes instead of downloading the
same contents again. A steady tree still uses **one request, zero local reads
and zero persistence**, as checked by the separate 50,000-note regression.
Resource IDs are optional: older caches and servers without them use guarded
ordinary reconciliation until that metadata is available.

The initial intensive run exposed an offline-restart bug: a client could attempt
stale writes and create the former parent before completing discovery. That run
made 15,282 requests when reconnecting. The regression now waits for complete
move correlation and checks that the old branch is never recreated. Pending
known files are filtered before scheduling workers, avoiding repeated disk stats
for every partial traversal batch. Conditional updates do not create directories.

Refreshed file validators now update cached directory children as well as the
live map; changed membership marks ancestors dirty. This prevents a final cache
merge or restart from restoring stale ETags and repeating 412s. A final root
validator detects concurrent traversal changes, with two bounded restarts per
cycle. Confirmed missing parents cover their descendants without one HTTP probe
per former file. A GET 404 during a move uses the same bounded per-file refresh
as 409/412, allowing unrelated work to continue. Failed absence probes preserve
local contents and stay queued.

OpenCloud documents [`oc:fileid` as a resource ID](https://docs.opencloud.eu/docs/dev/server/apis/http/webdav/).
The saved live collection checks its stability across note, folder and ancestor
moves. Cached subtrees are rebased only when both folder identity and ETag match;
changed or dirty branches are listed normally and destination exclusions apply.
An occupied local destination is never overwritten to complete a fast move.

The separate real-NAS shape fixture has **1,197 notes, 727 folders, 15 levels and
three clients**. Moving its intact tree takes **four requests per client, zero
GETs and 2.21 seconds across all three clients** in the recorded run. Renaming
180 individual notes while syncing also completes without downloading their
contents. Initial import still takes 193 seconds over that connection: this
optimization does not make first-time note transfer free. Original NAS notes
were inventoried read-only; the test uses anonymous names and fake contents.

Reports: [100,000-note move workload](../artifacts/stress-moves-0.1.13.json),
[50,000-note regression including two concurrent resets](../artifacts/stress-0.1.13.json),
[real NAS moves](../artifacts/live-moves-0.1.13.json), and
[actual Obsidian checks](../artifacts/obsidian-moves.json).
Synthetic timings run in one Node process with indexed HTTP and in-memory vaults;
they do not measure NAS capacity or a phone's memory/scheduling. Aggregate RSS
includes every vault, engine, fixture and snapshot clone. A 412 remains a valid
version-protection response during active edits; bounded retries and eventual
convergence are the required behavior, not suppressing conditions or overwriting
concurrent edits.

```sh
npm run test:moves
MOVE_STRESS_NOTES=4000 MOVE_STRESS_CLIENTS=3 MOVE_STRESS_REPORT=artifacts/stress-moves-ci.json npm run test:moves
```

## Local reset and targeted conflict refresh in 0.1.12

The complex **50,000-note / six-client / 20,000 ignored-file** synthetic workload
was rerun, including 5,001 folders and paths up to ten folder levels deep. Two
clients reset their entire note sets from the remote while the other four polled.
Both discarded stale local edits and 100 local-only notes each, preserved an
ignored image, and converged to the NAS fixtures without any remote writes.

That reset round took **12.0 seconds** in the indexed in-memory transport,
including **2.28 seconds** of cloned/serialized state persistence (174 MB total
across both clients). Recovery checkpoints are time-based, approximately every
five seconds, rather than a full cache write after every file or small chunk.
The next unchanged round used **one request per client, zero local reads and
zero state persistence**. Whole-process peak RSS was 2,403 MiB across six vaults,
engines and server fixtures; this is not memory per phone or a NAS speed claim.

Two regression workloads use **600 stale conflicts** each. Targeted and bulk
refresh update their snapshots without invalidating or recursively listing the
remote tree. A second explicit choice resolves stable versions; constantly
changing files retain their previous conflict after three bounded GET attempts.
Existing bulk-resolution checkpoints and failure isolation remain in place.

Report: [stress-0.1.12.json](../artifacts/stress-0.1.12.json).
Real Obsidian/NAS reset, offline-cache recovery and stale-conflict buttons are
covered separately in [TESTING.md](TESTING.md).

## Bulk conflict work in 0.1.11

Bulk choices use the configured transfer concurrency and checkpoint after each
32-file chunk, after its workers finish. A 1,000-conflict regression verifies
**34 state writes and one copy cleanup**, compared with 2,000 writes and 1,000
cleanups when resolving those notes individually. Resolved copies are not removed
until their state has been saved. Errors, changed versions and rule restrictions
leave affected conflicts intact; a wider outage bounds attempted files.

Only 50 individual conflict rows render initially, with a Show more action. Bulk
choices still include every current conflict. Failure notifications read existing
progress/queue counters; they add no polling timers, vault scans or HTTP requests.
The complex 5,000-note/three-client workload was rerun for this release:
[stress-0.1.11.json](../artifacts/stress-0.1.11.json).

## Complex vault workload in 0.1.10

The default scale fixture now contains **50,000 MD/TXT notes**, **20,000 ignored
attachments**, **5,001 folders** and **six clients** with independent vaults and
caches. Notes span the vault root and up to **ten folder levels**. The uneven
layout includes projects by client and year, meeting notes, journals, personal
areas, resource collections and nested imported archives. The widest folder has
5,001 immediate entries. Names include spaces, accents, punctuation and repeated
index filenames in different folders. Note sizes vary from 132 to 19,732 bytes;
frontmatter, wikilinks and embedded-image references are included as content.

The workload verifies selective updates in one project without relisting unrelated
branches; simultaneous edits; offline edits; moving a populated project; preserving
an ignored local attachment in its former folder; and another NAS move while a
client has a new note offline. That client restarts from its persisted queue before
reconnecting. The report includes the folder-depth histogram, sample paths,
per-client request/read counts, persistence cost and peak process memory.

Unchanged checks still require **one request, zero local reads and zero cache
writes per client**, independent of the deeper layout. The first scan must visit
more directories than the older shallow fixture. Timings therefore cannot be
compared directly with the older 250-folder workload.

```sh
npm run test:stress
STRESS_NOTES=5000 STRESS_CLIENTS=3 STRESS_REPORT=artifacts/stress-complex-small.json npm run test:stress
```

Results: [50,000 notes / six clients](../artifacts/stress-0.1.10.json) and
[smaller CI-equivalent workload](../artifacts/stress-complex-small.json).
These are real plugin engines using synthetic indexed HTTP and in-memory vaults
in one Node process. They do not measure NAS throughput, mobile scheduling or
Obsidian's link-resolution behavior. Actual Obsidian and NAS checks are recorded
separately in [TESTING.md](TESTING.md).

## HTTP 500 follow-up in 0.1.7

The configured transfer concurrency is now a ceiling. HTTP 429/5xx halves the
active HTTP limit down to one; after at least 20 successful requests and 60 seconds
without another overload response, it can increase by one. Cooldown extensions
also apply to workers already waiting. Pause releases cooldown and slot waiters.

One failing file remains queued while unrelated files continue. The same job is
deferred for the rest of that discovery cycle, preventing repeated retries in
each subsequent folder batch. A widespread outage stops scheduling after
`max(4, configured concurrency)` failed files; already active jobs finish. Failed
jobs move behind unattempted work, persist across restarts and trigger the existing
10–60-second polling backoff. Failed listings still cannot authorize deletion.

The 50,000-note / 20,000-ignored-file / six-client synthetic scenario passed again:
unchanged checks used one request and zero local reads per client; collision
reconciliation used three requests and zero reads per client. See
[stress-0.1.7.json](../artifacts/stress-0.1.7.json). These remain in-memory transport
measurements, not NAS timings or phone memory measurements.

Real NAS tests with controlled HTTP 500 injection and the limits of the server
diagnosis are documented in [TESTING.md](TESTING.md#http-500-recovery-in-017).

## Previous 0.1.6 measurements

Measured 8–9 December 2026, using Node 24 and a real OpenCloud NAS over HTTPS.
Only isolated development fixtures were mutated. New live fixtures are hidden so
an existing Space-root sync does not import thousands of synthetic notes.

## Reproduced problems and changes

- A single stale write discarded every directory cache. Another client's change
  could then force a complete traversal and reread tens of thousands of notes.
  The engine now refreshes the affected path, retries up to three times, and keeps
  a still-changing file queued without blocking unrelated transfers.
- A PUT accepted before a connection failure produced a false conflict on retry.
  Identical concurrent edits did too. When both sides changed, equal contents now
  converge; different contents retain an explicit conflict and its remote copy.
- A write without a response ETag could take another client's later ETag from a
  follow-up stat and incorrectly mark different bytes synchronized. That fallback
  now verifies bytes under the observed ETag. Upload-only files never perform this
  verification download and require a strong write validator instead.
- Parallel new uploads duplicated MKCOL calls. Workers now share creation promises.
  A parent removed while a client was offline is refreshed and recreated when a
  new local note needs it.
- A remote-only edit caused four local reads. Separating local-event dirtiness
  from remote discovery and removing a duplicate pre-write read reduces this to
  two, preserving the atomic-write and post-write checks. Local events still force
  hashing when timestamp and size happen to match.
- Retry waits were not promptly cancellable and workers could ignore a sibling's
  cooldown. Cooldowns now include jitter, respect Retry-After up to five minutes,
  apply after the last failed retry too, and are interrupted by Pause. DELETE is
  never blindly retried.
- Pending paths now survive restarts. Known browser-offline state stops checks;
  offline edits update a small queue instead of rewriting the entire cached tree.
  Online/visibility events wake synchronization. Other connection failures back
  off from approximately 10 to 60 seconds instead of polling at full speed.

## Synthetic scale comparison

Same workload: **50,000 MD/TXT notes**, **20,000 ignored PNG/PDF fixtures**, **six
clients** with separate vaults and state. An indexed in-memory WebDAV generator
avoids scanning the entire fake server for every folder. Production XML parsing,
hashing and sync logic execute normally. Persistence measurements include the
harness's snapshot clones and serialization; they are not actual disk timings.

| Measurement, per client unless stated | 0.1.5 | 0.1.6 |
| --- | ---: | ---: |
| Warm unchanged requests | 1 | 1 |
| Warm unchanged local reads / cache writes | 0 / 0 | 0 / 0 |
| Local reads for 20 remote edits | 80 | 40 |
| Largest request count to reconcile one collision | 254 | 3 |
| Largest local-read count in that collision recovery | 50,000 | 0 |
| Collision recovery elapsed time, two clients | 3.608 s | 0.712 s |
| Initial download elapsed time, all six clients | 29.319 s | 26.790 s |

The collision request reduction is **98.8%**. The initial timing difference is a
single-run CPU observation, not a network-speed guarantee. The workload also
checked distinct concurrent edits, one offline client, reconnection and preservation
of different simultaneous versions. The generator, all vault copies and snapshot
clones share one Node process, so its peak RSS does not represent one mobile client.

Reports: [0.1.5 baseline](../artifacts/stress-0.1.5.json),
[0.1.6 candidate](../artifacts/stress-current.json).
CI runs a smaller **5,000-note, three-client** version on pushes and releases.

## Real NAS workload

Fixture: **3,000 notes**, including a flat directory with 1,000 notes, 100 smaller
note directories, a large Markdown fixture, and **600 excluded images/PDFs**.
Three independent engine clients ran against the same files, with a measured
maximum of **12 concurrent HTTP requests**. Their local vault adapters were in
memory; these were not three physical phones or three Obsidian UI windows.

| Operation | Observed end-to-end duration |
| --- | ---: |
| Initial downloads to all three clients, 9,339 requests | 386.694 s |
| Warm unchanged rounds, all three clients | 0.356–1.342 s |
| Thirty distinct concurrent edits uploaded | 2.996 s |
| Subsequent propagation of those edits to peers | 11.090 s |
| Reconnection after an offline client's process restart | 3.681 s |
| Following propagation to all peers | 3.774 s |
| Lost response after accepted real PUT, then restart/recovery | 4.140 s |
| Forty remote deletions propagated to all three clients | 20.263 s |
| Final warm check, all three clients | 0.511 s |

The final check used one request and zero local reads per client. No NAS 5xx
responses occurred in this workload. Ignored attachments were not downloaded.
Identical simultaneous edits converged without false conflicts; different edits
retained both versions. Offline state, one lost response and 429/503 were injected
by the per-client transport; accepted writes and normal requests reached the NAS.

The fixture's initial seeding did encounter a real transport interruption; seeding
resumed confirmed files rather than creating a second fixture. This is separate
from the completed measured three-client run.

Full results: [live-stress.json](../artifacts/live-stress.json).

## Independent HTTP read-load check

A saved Postman collection ran locally with **three read-only virtual users for
one minute**, while the fixture was also being seeded by up to four writers.
Each iteration checked root metadata, listed the 1,000-note flat folder and read
a TXT note. **30 requests**, no transport errors and no failed assertions were
recorded. Average response time was **5.068 s**, p95 **17.610 s**; the **p95 < 5 s
gate failed**, while the error-rate gate passed. Exit code: **1**.

This failed latency gate is retained, not relabeled as a pass. It measures that
mixed workload and network path, not maximum NAS capacity. Large flat listings
and network/server response time remain real limits; client caching helps warm
checks but cannot eliminate the first directory listing or first note downloads.
Full online cache persistence also still scales with vault size.

Collection: [opencloud-load](../postman/collections/opencloud-load).
Sanitized output: [postman-performance.ndjson](../artifacts/postman-performance.ndjson).
Separate contract checks passed **12 requests / 19 assertions**, including stale
write rejection, safe MOVE, normal DELETE and write/read validators.

## Rerun

```sh
npm ci
npm run check
npm test
npm run test:stress
# Smaller deterministic CI workload:
STRESS_NOTES=5000 STRESS_CLIENTS=3 npm run test:stress

# Local ignored .env is required for all commands below.
# A new seed creates a fresh hidden folder under the configured test prefix.
LIVE_STRESS_SEED_ONLY=1 npm run test:stress:live
# Use this only to resume an interrupted seed, before running the workload:
LIVE_STRESS_SEED_ONLY=1 LIVE_STRESS_RESUME_SEED=1 npm run test:stress:live
npm run test:stress:live
node scripts/api-perf.mjs
node scripts/api-checks.mjs
```

Reseed before repeating the mutating live workload; it deliberately changes and
deletes fixture notes. The live fixture pointer remains in ignored `.private/`.
No raw captures or credentials are published. Desktop automatic scheduling and
offline events are covered separately in [TESTING.md](TESTING.md).
**Android/iOS physical hardware has not been exercised.**
