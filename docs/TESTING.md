# Validation and observed performance

Tested on **8–11 December 2026**, with Obsidian **1.15.1 on Linux**, Node 24,
and a real OpenCloud NAS reached over HTTPS. All remote mutations were restricted
to new subfolders of a dedicated development-test prefix. The 0.1.13 inventory reads production directory metadata only. Production names
stay in an ignored private file; all benchmark paths and contents are synthetic.
No original note was modified or moved.

## Folder cleanup and full reset in 0.1.19 (22 December 2026)

**278 automated tests pass**, including direct tests of the shipping Obsidian
adapter with independent physical contents and visible index objects. They cover
stale children, unindexed folders, delayed trash completion, nested/custom
configuration protection, hidden files, cancellation, persisted folder retries,
upgrade repair and full-reset interruption. Legacy already-started selective
recoveries continue safely; new reset confirmations explicitly select a full
content wipe preserving only active Obsidian configuration.

The [50,000-note reset workload](../artifacts/stress-folder-reset-0.1.19.json)
passes with two clients, 5,000 orphan folders per client, an import interrupted at
100 downloads, offline arrivals and nested NAS moves. It exercises 8,756 injected
folder-index retries and resumes pending cleanup after restart. Final bytes and
absence of old folders are asserted; both warm checks remain one request, zero
local reads and zero state writes. Initial fixture priming bypasses HTTP; the
actual reset downloads and moves use loopback HTTP. This is not iPhone hardware.

The [native folder/reset fixture](../artifacts/obsidian-folder-reset-0.1.19.json)
uses Linux Obsidian and an isolated NAS folder. The final targeted run skips
the legacy transfer smoke phase and checks real nested moves, injected stale
local children, repair of previously forgotten
managed folders, hidden/local-only/excluded content removal, preserved
configuration, a hung old sync, an injected GET 403, offline reload with a corrupt
large cache and full-reset intent retained by the small marker. Recovery calls
are checked for metadata/download methods only. Ordinary uploads resume afterward.
An initial attempt aborted before these scenarios because a real NAS staging
MOVE returned HTTP 425; that incomplete attempt is not counted as a pass.

```sh
npm run check
npm test
RESET_NOTES=50000 npm run test:reset
DISPLAY=:0 OCS_AWAKE_ONLY=1 OCS_FOLDER_FIXTURE=1 OCS_RESET_LOCAL_FIXTURE=1 \
  /home/ismola/Dev/opencloud-sync-lab/.venv/bin/python scripts/obsidian-live.py
```

All live mutations remain inside the harness's hidden unique NAS fixture; the
harness deletes it at exit. No existing user vault is reset by these tests.
The harness focuses its own window and accepts the author-trust prompt only for
its newly generated test vault, preventing another dialog from hiding reset
confirmation. Physical iPhone behavior is not claimed: the reported index lag is reproduced by
controlled injection against the real desktop adapter and model workloads.

## Hybrid detection in 0.1.18 (11 December 2026)

All **266 automated tests passed**, including SSE framing/UTF-8 fragmentation,
HTTP streaming, authentication/endpoint failures, redirect rejection, safe scope
and duplicate handling, simultaneous local/remote triggers, bounded event storms,
retry timers, adaptive polling, configuration migration and connection cleanup.
The existing engine/conflict/recovery/attachment tests remain in the same suite.
TypeScript checking, build and the browser-only bundle check passed. This project
has no separate ESLint command; Postman collection lint and `git diff --check`
are separate structural checks, not an ESLint run.

| Evidence | Workload and result |
| --- | --- |
| [50,000-note hybrid](../artifacts/stress-hybrid-50000.json) | Three independent engines, complex Unicode folders, actual loopback WebDAV/SSE; remote bursts, self echoes, blocked download, creates/moves/deletes, offline checkpoint/restart, automatic fallback/recovery, missing-event reconciliation. Passed. |
| [Native Obsidian](../artifacts/obsidian-hybrid.json) | Linux Obsidian 1.15.1 and the real NAS: legacy migration, authenticated event stream, SSE create/edit/move/delete, fallback/recovery, realtime safety reconciliation, preserved conflicts, browser-offline edits across plugin reload and automatic reconnect. Passed; exact bundle SHA recorded. |
| [Scale regression](../artifacts/hybrid-regression-scale.json) | 5,000 notes, three clients. Passed. |
| [Moves regression](../artifacts/hybrid-regression-moves.json) | 4,000 notes, three clients. Passed. |
| [Mixed-network regression](../artifacts/hybrid-regression-network.json) | 4,000 notes, eight clients; distinct delays/bandwidth, disconnections, ambiguous commits, truncation and overload. Passed. |
| [Cold import regression](../artifacts/hybrid-regression-downloads.json) | 4,000 notes, three clients, interrupted import and representation-changing proxy. Passed. |
| [Attachments regression](../artifacts/hybrid-regression-attachments.json) | 2,000 notes, 403 variable-size attachments plus 6,000 unreferenced images; three clients. Passed. |
| [Saved SSE authentication checks](../artifacts/postman-sse-auth.txt) | Real endpoint: missing/invalid credentials rejected. Two finite requests, four assertions passed; collection lint passed. |
| [Source compatibility](../artifacts/opencloud-sse-source-compatibility.json) | Source snapshots v1.0.0/v4.0.11/v7.2.7/v9.3.0/main; runtime evidence only for installed 9.3.0. |

The new HTTP peer extends the repository's existing indexed fixture. It is a
local controlled stand-in, not a deployed Postman simulation. Postman checks
intentionally do not consume an infinite authenticated stream. Positive browser
stream authentication and observed payload field types are recorded separately
in [native source research](../artifacts/sse-native-research.json). Its earlier
bundle hash identifies that research probe, not the final integration bundle.

A repeated native run [aborted during a read-only observation](../artifacts/sse-native-transient-observation.json)
when the HTTPS connection closed without a response, after its offline checkpoint
checks had passed. It is not counted as a complete pass. Observation predicates
now count transient read failures within their existing deadline; writes are
never retried by that helper. The final report records this counter.

The initial Python stream probe [timed out](../artifacts/sse-live-research.json).
Native browser streaming subsequently succeeded. Idle native connections also
sometimes needed a fixture change before headers/events arrived: the exact
intermediary cause was not established. The native harness repeatedly writes
only its isolated synthetic signal note while establishing a stream; the plugin
never writes heartbeat files. Native fallback uses an explicitly injected fetch
failure; network/HTTP fixture failures are intentional and are not reported as
NAS outages. Realtime missing-event recovery waits for the actual 30-second
safety timer. All live mutations remain inside a hidden unique test folder,
removed after completion; original NAS files are not changed.

The minimal dashboard is checked at 390 px with compact 44 px actions, a screen
control under 100 px and no horizontal overflow. Diagnostics are collapsed by
default and remain expanded across status updates when opened. Last sync and
diagnostic timestamps include a localized date and time. This desktop mobile-CSS preview
is not Android/iOS hardware validation. Browser offline emulation does exercise
real Obsidian vault events and persisted small pending queues, but not physical
radio failure or OS background scheduling. Windows/macOS/mobile devices and all
Cloudflare/CORS combinations remain manual validation work; hybrid fallback is
covered automatically. See [SSE diagnosis](SSE.md).

Reproduce from the repository root (Node 22+):

```sh
npm run check
npm test
npm run build
node scripts/check-bundle.mjs
HYBRID_NOTES=50000 HYBRID_REPORT=artifacts/stress-hybrid-50000.json npm run test:hybrid
```

Live runs additionally require ignored `.env`, local Postman/native Obsidian and
the existing dedicated test prefix. They create and remove only isolated fixtures:

```sh
npm run test:api:sse
DISPLAY=:0 OCS_HYBRID_FIXTURE=1 OCS_OFFLINE_FIXTURE=1 OCS_LAYOUT_FIXTURE=1 \
  /home/ismola/Dev/opencloud-sync-lab/.venv/bin/python scripts/obsidian-live.py
```

Initial hybrid research ran against an unreleased 0.1.17-based bundle; the final
native integration report records version 0.1.18 and its exact bundle SHA.
Historical release measurements below belong to their stated revisions.

## Two default rules in 0.1.17

The defaults contain exactly two rules: MD/TXT/Canvas/Bases both ways, followed
by any other referenced file both ways with a 10 MiB download limit. The second
rule uses regex `.` instead of a media extension allowlist. Unreferenced files,
hidden/internal paths and files above the download cap remain excluded.
Uploads retain their independent size policy. Custom matchers and limits are
preserved; unmodified 0.1.16 defaults upgrade automatically.

All **224 automated tests passed**. The reference workload now exercises ZIP,
EXE, CSV, DOCX and unknown extensions
as eligible referenced attachments. The automated suite also checks a file
without an extension and upgrading the previous default policy without
redownloading notes or resetting their baselines. Native Obsidian parsing
additionally exercises linked ZIP, CSV and DOCX files. Binary fixtures validate
transfer/selection, not rendering or executing attachments.

The fresh 50,000-note run passed with 4,003 variable-size attachments, 6,000
unreferenced images and three HTTP clients. All three warm checks remain one
request, zero note/reference reads and zero state writes. Native Obsidian/NAS
checks passed with all 33 selected files compared byte for byte, plus normal
note transfers, conflicts, deletions, nested moves and an offline edit across
reload. The isolated remote fixture was removed after the run.

Results: [0.1.17 attachment workload](../artifacts/stress-attachments-0.1.17.json),
[0.1.17 native Obsidian](../artifacts/obsidian-attachments-0.1.17.json).
The 0.1.16 results below describe the previous allowlist policy.

## Referenced attachments and core documents in 0.1.16

The default bilateral document rule now includes MD, TXT, Canvas and Bases.
The default attachment rule selects referenced image, PDF, audio and video files
up to 10 MiB per download; uploads have no size cap. Ordered exclusions and custom
upload-only policies remain authoritative. Changing filters on the same remote
target preserves note baselines, conflicts and recovery barriers. Removing a
reference does not authorize deleting either copy.

**223 automated tests passed.** Attachment checks cover every default extension,
zero bytes and exact size boundaries, reference ambiguity and escaping paths,
Canvas literal paths, filter upgrades, preserved custom rules, oversized responses
with incorrect metadata, and isolated attachment failures. Held downloads verify
that local note edits, newly referenced recordings and remote core-document
updates continue. Moves/deletions observed during attachment transfers wait for
ordinary authoritative discovery, preserving offline edits.

The large workload uses **50,000 notes, 4,003 binary assets, 6,000 unreferenced
images and three clients** in over 5,000 nested folders. Actual byte buffers range
from zero to 10 MiB + 1, rather than merely reporting large metadata sizes.
The model exercises 22 allowed attachment formats plus excluded ZIP/EXE files,
disconnects, truncated downloads, offline restart, NAS moves and concurrent
creates/moves/deletions. It verifies final bytes, selection and empty pending
queues. Changing the size limit preserves note baselines. Every warm client
uses one request, zero note/reference reads and zero state writes.

The fixture supplies declared cached references; it does not parse Markdown and
does not prove native Obsidian syntax support. Native parsing is checked
separately by `OCS_ATTACHMENT_FIXTURE=1` in `scripts/obsidian-live.py`, including
wiki links/embeds, aliases, fragments, percent-encoded relative/root paths,
frontmatter and reference definitions, and Canvas file/background/text cards.
Binary fixture bodies test transfer and filtering, not media decoding/rendering.

Reports: [large attachment workload](../artifacts/stress-attachments-0.1.16.json),
[CI attachment workload](../artifacts/attachments-ci-0.1.16.json),
[network regression](../artifacts/network-ci-0.1.16.json),
[cold download regression](../artifacts/downloads-ci-0.1.16.json).
The native report records the SHA-256 of the bundle copied into the test vault:
[Obsidian attachment checks](../artifacts/obsidian-attachments.json).
Physical Android/iOS hardware has not been exercised.

The final native run verified all 30 selected attachment files byte for byte,
including exact 10 MiB and 10 MiB minus one boundaries. Over-limit, unreferenced,
blocked-extension and wrong nearby Canvas-root matches were never downloaded.
Normal MD/TXT transfers, image upload, conflict preservation/resolution, normal
DELETE and NAS deletion propagation passed. A 120-note nested NAS folder move
used zero GETs and retained Obsidian file objects; an offline edit followed a
second move across plugin reload. A local note update reached the NAS in about
1.3 seconds while an attachment GET remained deliberately held. Canvas/Base
updates, referenced local audio upload and the new filter controls were checked.
The final successful run followed an earlier fixture-preparation connection
interruption; that interruption was not relabeled as a plugin test pass.

Saved live WebDAV regression: **12 requests, 19 assertions, zero failures**.
Sanitized result: [0.1.16 contract checks](../artifacts/postman-0.1.16.txt).

Rerun after `npm run build`:

```sh
npm run check
npm test
npm run test:attachments
ATTACHMENT_NOTES=2000 ATTACHMENT_FILES=400 npm run test:attachments
OCS_ATTACHMENT_FIXTURE=1 OCS_MOVE_FIXTURE=1 OCS_DELETE_FIXTURE=1 OCS_LAYOUT_FIXTURE=1 python scripts/obsidian-live.py
```

## Cloudflare download validators in 0.1.15

The reported initial iPad import was investigated via the actual public tunnel.
This workstation uses split DNS: resolving the public hostname normally reached
the NAS directly, with no Cloudflare response headers. Explicit public DNS and
TLS hostname validation were therefore used for the tunnel checks.

The real tunnel returned **HTTP 200**, `CF-Cache-Status: DYNAMIC` and a weak
GET ETag (`W/"..."`) when Brotli compression was negotiated. PROPFIND retained
the strong origin ETag. Version 0.1.14 rejected that mismatch as a synthetic
HTTP 412, retried unchanged notes and could never complete their initial import.
An identity-encoded GET returned the matching strong ETag. This reproduces a
failure mechanism on the configured tunnel, not an observation of iPad hardware.
It is consistent with [Cloudflare's documented ETag transformations](https://developers.cloudflare.com/cache/reference/etag-headers/).

Downloads now request identity encoding and `no-cache, no-transform`, preserving
exact strong ETag comparison and local-edit guards. A normal successful download
still needs one request. A persistent proxy validator mismatch is described as
a download verification failure instead of claiming the server returned 412.
Real HTTP 412s retain their separate diagnostics and bounded retry handling.

**199 automated tests** include a cold root import behind a transforming proxy,
real concurrent edits, a server ignoring GET conditions, preserving the previous
local bytes/baseline after missing/weak/different validators, and restart recovery.

The new cold HTTP workload imports **50,000 notes in 4,432 folders**, with
**10,000 ignored images and three independent clients**. Unlike the previous
mixed-network workload, the initial import traverses real loopback HTTP. A
legacy compressed GET first exercises actual Brotli transformation. All three
clients finish with every note's bytes verified, zero conflicts and no pending
notes; one pauses after 120 notes and resumes from persisted state. The observed
run takes **95.6 seconds** across all clients, with approximately **1,532 MiB**
peak RSS for the single process containing server and three in-memory vaults.
This is not a mobile throughput/memory measurement or an emulation of iOS suspension.
Report: [cold import](../artifacts/stress-downloads-0.1.15.json).

A separate real-NAS fixture imports **96 notes into three clients through the
public Cloudflare endpoint**, resumes one interrupted client, verifies a local
conditional upload and propagation to the other clients, and finishes with one
request/zero local reads per unchanged client. The run observed **453 Cloudflare
responses**, including two deliberately compressed weak validators and **296
identity GETs**. Its hidden fixture was removed in finally.
Report: [real tunnel](../artifacts/live-downloads-0.1.15.json).

The saved proxy collection passes **four requests and eight assertions**, exit
code 0, through a local forwarding endpoint that routes to the public tunnel and
retains its real ETags. The forwarder only decodes transfer compression for the
assertions. The separate strict GET-condition diagnostic has **one failed
assertion, exit code 1**: this NAS returns 200 even for an incorrect GET If-Match.
The direct NAS check also returns 200, independently of Cloudflare.
That failing result is preserved; the client independently rejects the wrong
response ETag. It is not a passing server capability claim.
Evidence: [client contract](../postman/collections/opencloud-download-validators),
[passing run](../artifacts/postman-downloads.txt),
[strict diagnostic](../postman/collections/opencloud-get-preconditions),
[failed strict run](../artifacts/postman-get-preconditions.txt).

```sh
npm run test:downloads
DOWNLOAD_NOTES=4000 DOWNLOAD_REPORT=artifacts/downloads-ci.json npm run test:downloads
npm run test:downloads:live
DISPLAY=:0 OCS_DOWNLOAD_FIXTURE=1 OCS_RETRY_FIXTURE=1 /path/to/python scripts/obsidian-live.py
```

Actual Obsidian 1.15.1 desktop completes a 96-note cold import and verifies the
headers supplied to native requestUrl and the matching strong response ETag on a
subsequent update. A persistent injected real HTTP 412 leaves only its note
pending while healthy downloads continue, then recovers without resetting the
cache. The tested bundle hash matches the release bundle. No iPad/iOS hardware
was available. Results: [desktop report](../artifacts/obsidian-downloads.json).

## Unequal links and mixed operations in 0.1.14

**191 automated tests** pass. New regressions cover transport failures and timeouts
without starving healthy downloads; sanitized network diagnostics; pending local
deletions following moved resource IDs; local choices applying deletion conflicts;
ambiguous deletion acknowledgements; persisted own-staging cleanup; preserving
other clients' temporary uploads; and read-only recovery deferring housekeeping.
Failed unchanged cleanup does not repeatedly write the whole synchronization cache.

The new loopback HTTP workload primes **50,000 notes and 20,000 ignored assets**
into eight independent client caches, then uses link profiles of 1–80 ms latency
and response byte-rate delays down to 256 KiB/s. One client remains offline with
edits/deletions, another disconnects and restarts, and the fixture injects failures
before server handling and after successful writes. A dedicated phase asserts six
truncated GET bodies were actually exercised. It also injects four 429/503s,
holds a response until Pause, and checks a late response cannot restart the stopped
engine. Mutations include remote churn, 40 local moves, local/remote deletes,
2,000 new deeply nested notes, an entire folder move, and deletion of half that
batch's subtrees. A new offline note survives inside a removed ancestor; an ignored
image keeps only its necessary local folders. Final contents are compared on every
client, including absence of orphan notes and leaked tracked staging files.

The **100,000-note/six-client** move regression is rerun separately. Reports:
[network workload](../artifacts/stress-network-0.1.14.json),
[scaled CI workload](../artifacts/network-ci-0.1.14.json), and
[large moves](../artifacts/stress-moves-0.1.14.json).
The initial large import bypasses injected link delays; profile stages use actual
loopback HTTP. These are simulated link conditions, not physical mobile devices,
OS packet loss or measurements of NAS throughput.

A separate real-NAS fixture uses **96 notes, 16 new uploads and three independent
clients** with additional 0/20/40 ms delays. A real accepted staging PUT has its
response deliberately discarded, cleanup initially fails, and the client restarts
from persisted state. Healthy uploads continue; reconnect cleans only its own
temporary file. Offline edits/deletions follow an actual NAS folder move. A content
edit against a deletion stays a conflict, and local choice sends normal DELETE.
After convergence, each unchanged client uses one request. All files are synthetic
inside a hidden unique folder, removed in finally.
Report: [live-network-0.1.14.json](../artifacts/live-network-0.1.14.json).

Actual **Obsidian 1.15.1 desktop** verifies the same moved offline-deletion behavior
and the dashboard's explanation and **Use local** button, alongside ordinary note
transfers, normal DELETE, embedded-image upload-only rules and narrow layout.
Report: [obsidian-network.json](../artifacts/obsidian-network.json). Its hash comes
from the bundle copied into the running test vault, not a later working-tree build.
Android/iOS hardware remains untested.

```sh
npm run test:network
NETWORK_NOTES=4000 NETWORK_MUTATIONS=240 NETWORK_TIME_SCALE=0.03 NETWORK_REPORT=artifacts/network-ci.json npm run test:network
npm run test:network:live
npm run build
DISPLAY=:0 OCS_NETWORK_FIXTURE=1 OCS_MOVE_FIXTURE=1 OCS_DELETE_FIXTURE=1 OCS_LAYOUT_FIXTURE=1 /path/to/python scripts/obsidian-live.py
```

### DELETE precondition limitation observed in 0.1.14

The strict saved diagnostic sent DELETE with a deliberately incorrect If-Match
to a synthetic note on the configured NAS. It returned **204**, and the following
GET returned **404**: the version condition was ignored. All **three assertions
fail**, and the command deliberately retains its **nonzero exit status** rather
than turning this into a passing capability check. The separate normal WebDAV
contract still passes. Diagnostic fixture cleanup runs in finally.

```sh
npm run test:delete-preconditions
```

Evidence: [strict collection](../postman/collections/opencloud-delete-preconditions),
[failed run](../artifacts/postman-delete-preconditions.txt), and
[structured assumptions](NETWORK-SIMULATION.context.yaml).
The [upstream DELETE handler](https://github.com/opencloud-eu/reva/blob/main/internal/http/services/owncloud/ocdav/delete.go)
also shows no ETag passed to DeleteRequest; that source inspection supports the
observation but does not establish behavior of every release or deployment.

Per user instruction, the plugin continues normal DELETE managed by OpenCloud.
Fresh preflight metadata and no blind retry reduce risk, but a concurrent edit
between that check and DELETE cannot be made atomic solely by this client.
No locking or server configuration is changed by these tests.

## Moves, stale validators and offline clients in 0.1.13

**179 automated tests** pass, including 23 focused move regressions. They cover
stale conditional GET validators across restarts, GET 404 during moves, renamed
conflicts, initial import conflicts without baselines, existing local destinations,
resource replacement with reused ETags, rules at the destination, failed parent
and individual-file probes, partial traversal, and bounded root revalidation.
A restarted client with offline edits must not create old moved directories or
stat every deferred file in every directory batch. A move between completed
discovery and a conditional PUT is tested separately.

The read-only production inventory found **1,197 MD/TXT notes, 3,254 folders and
16,045 other files**, with notes up to **14 folder levels** deep. Actual paths and
sizes stay in `.private/nas-layout.json`, mode 600. The public
[inventory report](../artifacts/nas-layout.json) contains aggregate counts only.
No note contents were read by this inventory.

The isolated live workload copies that distribution using anonymous names and
synthetic contents: **1,197 notes, 727 selected/ancestor folders, 15 levels,
100 ignored images and three independent clients**. It moves the entire tree
twice, keeps one client offline with edits, restarts it, converges the changes,
and renames 180 notes while all clients discover changes. An intact whole-tree
move takes **four requests per client and zero GETs**. The fixture is restored
and deleted in `finally`; original notes are untouched. These use real NAS HTTP
with in-memory local vaults. See [live report](../artifacts/live-moves-0.1.13.json).

The saved Postman move collection passes **16 requests and 40 assertions** against
a separate hidden fixture. It verifies old-path absence, conditional GET bytes,
Unicode renames, ancestor moves and restoration. Resource IDs remain stable
across all tested moves. The collection is linted and runs locally with
`--no-report-events`; credentials and row files are never published. See
[the saved collection](../postman/collections/opencloud-moves) and
[sanitized output](../artifacts/postman-moves.txt).

Actual **Obsidian 1.15.1 on Linux** verifies a populated 120-note nested folder
move with **zero GETs**, preserving each existing `TFile` object. A second move
with offline local edits and a different NAS edit survives plugin reload and
converges at the new paths without recreating the old parent. Existing folder
cleanup, hidden-file preservation, new offline-note uploads, small persistent
queues, MD/TXT transfers and upload-only embedded images are rerun. A narrow
390-pixel layout checks controls, spacing and screen-awake placement.
Report: [obsidian-moves.json](../artifacts/obsidian-moves.json). Screenshots are
desktop/narrow-layout observations, not Android/iOS hardware tests.

Reproduce (credentials remain in ignored `.env`):

```sh
npm run test:api:moves
NAS_LAYOUT_FOLDERS=4000 npm run test:nas-layout
MOVE_SEED_ONLY=1 npm run test:moves:live
npm run test:moves:live
npm run test:moves
npm run build
DISPLAY=:0 OCS_MOVE_FIXTURE=1 OCS_FOLDER_FIXTURE=1 OCS_OFFLINE_FIXTURE=1 OCS_LAYOUT_FIXTURE=1 /path/to/python scripts/obsidian-live.py
```

The live move test requires the preceding private inventory and seed step. The
seed step intentionally leaves only its uniquely named fixture for the test to
consume; failed seeding removes it. The Obsidian harness uses a separate vault
and profile and removes its hidden NAS fixture at exit. The default synthetic
move workload uses 100,000 notes and six clients; CI uses 4,000 and three.

## Local reset and stale conflicts in 0.1.12

The dashboard and settings expose **Reset local from NAS**, with a confirmation
for permanent replacement without backups or local trash. The isolated real
Obsidian/NAS fixture checks cancellation, new downloads, divergent local notes,
permanent removal of a local-only nested note, pruning its old empty folders,
preservation of an upload-only image and absence of NAS writes during recovery.
A deliberately hung metadata request verifies that the button releases the old
engine immediately. One GET 403 is deliberately injected. The fixture then goes
offline, reloads the plugin with a deliberately truncated main cache, and verifies that the separate
recovery marker preserves read-only recovery. Reconnection finishes the reset,
removes the marker and resumes ordinary two-way uploads. A 390-pixel viewport
checks the reset button's touch target and horizontal overflow.

The same UI fixture verifies automatic snapshot refresh after 12 remote conflicts
change, followed by a successful second bulk choice. **Refresh all conflicts**
updates another 12 conflicts without a recursive tree listing or NAS writes.
Its button is deliberately clicked just after a controlled automatic poll starts;
the action waits for the check and runs instead of losing the click.
**Use all remote** then resolves them. Unit tests cover two sets of **600 stale
conflicts**, bounded retries on a constantly changing remote, interruption,
permanent local deletion, corrupt-listing safety and failed completion storage.

```sh
OCS_RESET_LOCAL_FIXTURE=1 OCS_BULK_CONFLICT_FIXTURE=1 OCS_LAYOUT_FIXTURE=1 python scripts/obsidian-live.py
```

Results and exact tested bundle SHA-256:
[obsidian-reset-local.json](../artifacts/obsidian-reset-local.json).
The injected 403 and truncated cache are controlled fault tests, not observed NAS
failures. These are desktop tests; Android/iOS hardware was not tested.

## Bulk conflict actions and failure notices in 0.1.11

The real Obsidian/NAS fixture creates 60 simultaneous conflicts, shows 50 individual
rows and uses the actual **Use all remote** button to resolve all 60. It then
chooses **Use all local** for 12 conflicts with one deliberately injected
PROPFIND 403. Eleven notes upload; the denied conflict and its copy remain, its
error appears in the summary, and another click after removing the injected
response resolves it and removes the empty conflict folder. A 390-pixel viewport
is measured inside the same CDP session that captures it, with both bulk buttons
at least 44 pixels high and no horizontal overflow.

The same fixture injects an error while a normal note tab is active. A brief
notice appears without changing tabs, repeated sync attempts do not duplicate it,
and its button opens the dashboard. An active dashboard suppresses further notices.
The real settings switch persists and mutes notices. A controlled notice-policy
clock advances a persistent injected GET 412 past one minute; a stuck notice
appears and its actual seven-second auto-dismiss is observed. No global browser
clock or network timing is changed for this check.

```sh
OCS_BULK_CONFLICT_FIXTURE=1 OCS_NOTICE_FIXTURE=1 OCS_LAYOUT_FIXTURE=1 python scripts/obsidian-live.py
```

Results and exact tested bundle SHA-256:
[obsidian-bulk-conflicts.json](../artifacts/obsidian-bulk-conflicts.json).
These are desktop Obsidian tests, not mobile hardware tests. The injected 403/412
responses are isolated to synthetic fixture notes; they are not NAS failures.

## Folder moves and compact dashboard in 0.1.10

The real Obsidian/NAS fixture verifies moving a nested folder over WebDAV,
downloading its new location and removing its old empty ancestors from both disk
and Obsidian's Files explorer. It separately checks hidden local-file preservation,
keeping a remotely retained empty folder, and uploading a new offline note after
another client moves its whole ancestor branch. Only dedicated hidden development
folders are used.

The dashboard fixture injects a persistent GET 412 for one synthetic note and
verifies that the panel identifies its path, operation and per-session failed
attempt count while a healthy note downloads. Removing the injected response
recovers the queue without resetting caches. Screen-awake lifecycle and offline
reload tests also pass. At a 390-pixel desktop viewport with Obsidian mobile CSS
enabled, action buttons measure 44 pixels high, the screen-awake control remains
below 100 pixels, and the panel has no horizontal overflow. This is a CSS preview,
not an Android/iOS hardware test.

```sh
OCS_DELETE_FIXTURE=1 OCS_FOLDER_FIXTURE=1 OCS_RETRY_FIXTURE=1 \
OCS_FILE_STATUS_FIXTURE=1 OCS_OFFLINE_FIXTURE=1 OCS_AWAKE_FIXTURE=1 \
OCS_LAYOUT_FIXTURE=1 python scripts/obsidian-live.py
```

Folder cleanup tracks parents of synchronized two-way files. Existing baselines
seed that ownership when upgrading; unrelated empty local folders are preserved.
Folders left orphaned by older versions after their baselines were already removed
cannot be safely distinguished from manual folders and are not swept automatically.

## Automated regression suite

`npm test`: **156 tests passed, 0 failed**. The suite covers:

- Default MD/TXT rules, upload-only embedded images, ordered regex filters,
  ignored subtrees, internal folders, and custom vault configuration folders.
- Bulk local/remote resolution, 1,000-conflict batches with 34 state writes and
  one final cleanup, bounded parallelism, version/rule checks, partial errors,
  interrupted batches/restarts, bounded outages and retaining backups after a
  persistence failure. Dashboard actions are refreshed after the busy gate clears.
- Failure-notice deduplication, five-minute reminders, brief connection flaps,
  one-minute stalled retry detection across polls, real transfer progress,
  dashboard/background/muted suppression and unchanged target identity.
- New files and edits in both directions, persisted caches, offline edits,
  and warm restarts.
- Simultaneous edits, preserved conflict copies, explicit conflict resolution,
  and edits occurring during downloads or before a vault write promise resolves.
- Atomic creation and conditional-update safeguards.
- Opt-in normal WebDAV DELETE, a fresh ETag check before deletion, refusing
  directory/root deletion and avoiding blind retries after a failed DELETE.
- Resolved conflict copy cleanup, retaining pending copies during failed or
  interrupted resolutions, legacy cleanup and preserving unknown/manual files.
- Remote deletions immediately after upload, including incomplete discovery
  followed by a restart, and images absent from the local vault.
- Removing empty former synced folders after NAS moves, preserving hidden files,
  local attachments, unsynced notes, manual child folders and empty folders still
  present remotely. Failed checks persist across restart, incomplete discovery
  cannot authorize cleanup, and unrelated NAS media folders are not candidates.
- Recreating every missing ancestor of an offline upload after a nested NAS move,
  and showing paths, HTTP operations and cumulative failed attempts for 409/412.
- Unlimited bulk deletions by default and when upgrading, optional absolute
  limits, inclusive boundaries, raising/disabling limits and resuming a saved
  deletion queue without resetting the baseline. Limits do not block sync when
  deletion propagation is disabled.
- File status from cached metadata with no reads/requests, separate concurrent
  transfer states, conflicts, excluded files and failed uploads. Warm unchanged
  checks send no file-status change notifications.
- Accepted writes with lost acknowledgements, identical simultaneous edits,
  post-upload validator races, per-file 412 recovery and preserving other caches.
- Shared directory creation, recreating offline-removed parents, cancellable
  Retry-After waits and cooldowns after final retries or a throttled DELETE.
- Persistent pending jobs, same-timestamp edits across restarts, retaining
  unresolved conflict copies during deferred refresh, and small offline checkpoints.
- Isolating a persistent per-file HTTP 500 while other notes finish, bounded
  failures during a widespread outage, rotating failed jobs to prevent starvation,
  and attempting deferred jobs once per cycle across discovery batches.
- Automatic HTTP concurrency reduction after overload, cancelling queued HTTP
  slots on Pause, and convergence when a server rejects excess parallel downloads.
- Accepted PUT/MOVE/DELETE operations followed by HTTP 500, preserving recreated
  notes, diagnostics without response bodies/credentials, and retaining caches
  and local notes when a folder listing fails.
- Recognizing valid Missing parent ID storage errors without repeated requests
  or overload throttling, preserving local notes omitted from remote listings,
  keeping baselines/jobs across restart, and allowing healthy work to finish
  even when more than four paths have broken metadata.
- Screen wake-lock demand/release, rapid tab switches, late requests completing
  after leaving/unloading, duplicate requests, OS releases, unsupported devices,
  rejected requests/manual retry, and changing the preference without changing
  the synchronization target.
- Permission failures, malformed XML, and recovery after a process restart
  following a failed remote update or trash operation.
- A synthetic **10,000-note** tree: a warm unchanged check makes one request,
  reads zero local files, and does not rewrite the persisted state.
- A synthetic **15,000-folder Space root**: its root note downloads after one
  folder listing, before traversing the other folders. Pause retains the queue.
- Resumable discovery after pauses and failed later batches, deferred deletions
  until traversal completes, small caches without remote-only images, and
  cancellation of a hung network request.
- One thousand unreferenced local images produce no file reads and no
  individual remote metadata requests.

The synthetic transport is used for deterministic regression checks, not as
evidence of NAS network speed.

`npm run check`, `npm run build`, and `node scripts/check-bundle.mjs` pass.
The bundle has only `obsidian` as an external runtime dependency; Node APIs stay
in development tooling.

## Dashboard screen awake in 0.1.9

The new preference defaults to true, including upgrades. It uses the browser's
[Screen Wake Lock API](https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API)
only while the sync dashboard is the active Obsidian view, its document is visible
and its window has focus. Switching tabs, backgrounding the app, closing the view,
turning the option off or unloading the plugin releases only this plugin's lock.
An acquisition that completes after leaving is released as well. An OS release
does not trigger an immediate retry loop; foreground/tab changes or the Retry
button can request a new lock.

The dashboard switch saves the preference without restarting the engine. The
global settings switch also controls the same preference. Unsupported or rejected
requests are reported in the panel and do not affect synchronization. No wake-lock
timers, extra WebDAV calls, file reads, native modules or global timeout changes
are introduced. This does not keep synchronization running after the app is
suspended or override the power button or device restrictions.

`OCS_AWAKE_FIXTURE=1` exercises real Obsidian tab selection, the dashboard toggle,
global settings, background/foreground events, plugin unload and preference reload
with a controlled browser API and foreground state. The actual desktop API result
is recorded separately; a supported API is not proof that a physical phone remains
awake. Android/iOS hardware has not been tested.

In this run, the native Linux desktop API reported an **active** screen wake lock
while the dashboard was focused. The controlled lifecycle checks also verified
that Retry is hidden when unneeded and can reacquire an OS-released lock. Full
desktop results are in [obsidian-desktop.json](../artifacts/obsidian-desktop.json);
the focused `OCS_AWAKE_ONLY=1 OCS_AWAKE_FIXTURE=1` rerun is in
[obsidian-awake.json](../artifacts/obsidian-awake.json).

## HTTP 500 recovery in 0.1.7

The reported intermittent mobile HTTP 500 was **not reproduced** on the NAS.
The saved real WebDAV contract checks passed **12 requests / 19 assertions**.
A separate read-only inspection of 64 production directories returned successful
listings; it read metadata only and did not change production files. This sample
does not establish that every file or operation is healthy.

`node --import tsx scripts/live-recovery.ts` used a new hidden NAS test folder,
16 initial notes, two independent in-memory client vaults and **five deliberately
injected HTTP 500 responses**. A persistent failure kept one download queued while
15 others completed; a restarted engine recovered it. PUT and MOVE acknowledgements
were replaced with HTTP 500 after actual NAS commits; both converged without false
conflicts. The second client received all 17 final files. The actual NAS returned
no HTTP 500 during this run. See [live-recovery.json](../artifacts/live-recovery.json).

The real Obsidian harness can also inject one persistent download failure through
`OCS_SERVER_ERROR_FIXTURE=1`. It verifies unrelated downloads, durable pending jobs,
reduced request concurrency, visible operation/request ID and recovery without a
cache reset. These are controlled failures, not evidence of the mobile error's
underlying server cause. Physical Android/iOS hardware remains untested.

## Reproduced metadata failure and recovery in 0.1.8

After receiving a specific affected path, read-only production requests reproduced
HTTP 500 with the allowlisted error **Missing parent ID on node**. The same path
also returned HEAD 500 and was absent from a successful parent listing. A healthy
neighbor returned 207 and genuinely missing paths returned 404. The server's
capabilities reported OpenCloud **9.3.0**.

The user restarted the OpenCloud container. The selected note then returned
PROPFIND **207**, HEAD **200**, and appeared in its parent's successful listing.
No production note was rewritten, removed or renamed during diagnosis.

The saved read-only collection passed **3 requests / 6 assertions**, exit 0,
after that restart. See [metadata-diagnostic.txt](../artifacts/metadata-diagnostic.txt)
and [metadata-recovery.json](../artifacts/metadata-recovery.json). Real paths and
server identifiers are excluded from these public reports. For reproduction and
the limits of the diagnosis, see [METADATA-ERRORS.md](METADATA-ERRORS.md).

The Obsidian harness's `OCS_METADATA_FIXTURE=1` option deliberately simulates the
same omitted-listing/direct-stat-error combination in its isolated test folder.
It checks that the local note and baseline survive with deletion propagation
enabled, unrelated downloads finish, the diagnosis appears in the dashboard,
and the pending note converges after the injected fault is removed.

## Live engine against OpenCloud

Historical 0.1.0 engine benchmark. Fixture: **1,000 Markdown notes**, one TXT file, **100 remote image fixtures**,
20 note subfolders and one media folder. Local storage in this test uses an
in-memory adapter; network requests target the real NAS.

| Operation | Observed duration | Plugin requests |
| --- | ---: | ---: |
| Initial discovery and 1,001 note downloads | 109.51 s | 1,033 |
| Warm unchanged check 1 | 0.404 s | 1 |
| Warm unchanged check 2 | 0.307 s | 1 |
| Warm unchanged check 3 | 0.308 s | 1 |
| Existing local note edit | 0.717 s | 2 |
| Remote note edit, including changed-branch discovery | 3.382 s | 5 |
| New local TXT | 1.838 s | 4 |
| New embedded local image | 1.854 s | 4 |
| Simultaneous edits preserved as a conflict | 1.946 s | 4 |
| Unchanged check after transfers | 0.311 s | 1 |
| Restart with persisted state | 0.820 s | 2 |

The 100 NAS image fixtures were not downloaded. Startup performs an extra
metadata validation. Network timings vary; these are observations from one
test session, not service-level guarantees.

Machine-readable results: [live-engine.json](../artifacts/live-engine.json).

## Live 0.1.2 discovery regression

`node --import tsx scripts/live-discovery.ts` created **96 folders**, two notes,
and 20 ignored image fixtures in a new isolated NAS folder. The first note
downloaded in **5.528 s**, including initial connection safeguards, after just
**one folder listing**. Pause retained all 96 pending folders. A new engine
resumed the queue in **12.076 s** without listing the root again. No remote
images downloaded; the next unchanged check used one request.

Results: [live-discovery.json](../artifacts/live-discovery.json). This live fixture
does not claim to benchmark 15,000 real NAS folders; that regression is synthetic.

## Historical 0.1.2 synchronization inside real Obsidian

The **0.1.2** bundle was loaded into a separate Obsidian profile and test vault.
The measurements include the edit debounce or remote polling delay and the
observer's verification request. They are not just individual HTTP durations.

| Automatic action | Observed end-to-end duration |
| --- | ---: |
| Create a Markdown note → NAS | 3.170 s |
| Edit an existing Markdown note → NAS | 3.072 s |
| Edit a Markdown note on NAS → Obsidian | 3.415 s |
| Create a TXT file → NAS | 2.320 s |
| Create a TXT file on NAS → Obsidian | 4.171 s |
| Embed a local image in a note → NAS | 2.891 s |

Also verified in the running app:

- NAS-only PNG and PDF files remained absent locally; the plugin made no GET
  requests for them.
- Concurrent edits preserved both local and remote note versions.
- Explicitly choosing the local version resolved the conflict on the NAS.
- The dashboard rendered at desktop and narrow desktop viewport widths.
- With `OCS_DISCOVERY_FIXTURE=1`, a note appeared before traversal finished.
  Clicking the dashboard's Pause stopped new requests and saved 96 pending
  folders. Pause verification took 0.411 s, including a deliberate 0.4 s wait
  to check that request counts stayed constant. Resume completed the scan.

Machine-readable results: [obsidian-desktop-0.1.2.json](../artifacts/obsidian-desktop-0.1.2.json).

## Live 0.1.3 conflict cleanup and deletion regression

The release bundle was tested in a fresh Obsidian desktop profile against a new
isolated folder on the real NAS. MD/TXT creation and edits synchronized both
ways, embedded images uploaded and NAS-only PNG/PDF files were not downloaded.
Concurrent edits preserved both versions. Choosing a conflict resolution
removed the auxiliary copy, its generated subfolder and the empty
`OpenCloud sync conflicts` root from the vault.

Deleting a note through Obsidian's file manager issued a normal WebDAV DELETE,
with no MOVE and no `.opencloud-sync/trash` copy. A subsequent deletion on the
NAS propagated to Obsidian's configured trash, including for a newly uploaded
TXT. The dashboard was captured at desktop and narrow desktop widths.

Results and end-to-end timings: [obsidian-desktop-0.1.3.json](../artifacts/obsidian-desktop-0.1.3.json).
The report records the tested bundle's SHA-256 for comparison with the release.
Current screenshots: [desktop](images/dashboard-desktop.png),
[narrow desktop](images/dashboard-narrow-desktop.png).

The tested OpenCloud server ignores `If-Match` on DELETE. The client checks the
latest ETag immediately before deleting and does not blindly retry DELETE after
an error, but cannot make deletion atomic against every concurrent server edit.
OpenCloud controls native trash and retention; the plugin does not purge it.

## Live 0.1.4 configurable bulk deletion regression

The release bundle was loaded in a fresh isolated Obsidian desktop profile
against a new NAS test folder. Existing saved settings without the new field
loaded with a remote deletion limit of 0. After synchronizing 12 TXT fixtures,
the test selected a limit of 5 and removed all 12 from the NAS while the plugin
was stopped. Reconnecting showed the configured limit and retained all local
notes. Negative, fractional and non-finite limits were rejected without changing
the active engine or saved limit.

The actual **Remote deletion limit** settings control was changed to **0**, then
**Save and reconnect** was clicked. The saved value persisted as 0 and all 12
pending deletions completed. A subsequent Markdown creation uploaded normally.
The same run also covered regular MD/TXT transfers, image filtering, conflict
copy/folder cleanup and normal WebDAV DELETE in both directions.

Results, timings and bundle SHA-256: [obsidian-desktop-0.1.4.json](../artifacts/obsidian-desktop-0.1.4.json).

## Live 0.1.5 file explorer status regression

The release bundle was loaded into real Obsidian with the core Files explorer.
MD/TXT synchronization and embedded-image upload still passed against a fresh
isolated NAS test folder. The actual DOM badges showed a warning on a conflicting
note and returned to a green check after resolution. A paused new note showed
pending; a PDF excluded by rules showed excluded. An intentionally held fixture
upload showed transferring while a second new note showed pending and previously
synchronized files retained their green checks.

After releasing that upload, both notes became synchronized. The actual
**File explorer status icons** switch was turned off and on, with
**Save and reconnect** each time: all badges disappeared and reappeared, and the
saved boolean matched each selection. Renaming a file updated its row status
without duplicate badges. The screenshot shows the actual explorer and dashboard,
not a mockup. The icon renderer only uses existing DOM rows and in-memory metadata.

Results and bundle SHA-256: [obsidian-desktop-0.1.5.json](../artifacts/obsidian-desktop-0.1.5.json).
Screenshot: [file explorer status](images/explorer-file-status.png).

## Live 0.1.6 performance and offline recovery

See [PERFORMANCE.md](PERFORMANCE.md) for the 50,000-note/six-client synthetic
comparison and 3,000-note/three-client NAS run, including observed latency limits.

The release bundle was also exercised in real Obsidian desktop. The test retained
the CDP session throughout a browser-offline interval, created and edited notes,
and checked that no NAS requests started. A small pending file recorded the paths
without rewriting the existing state cache. Disabling and enabling the plugin
while still offline recovered those jobs with zero HTTP requests. Emulating the
online event resumed uploads automatically. Normal MD/TXT transfers, embedded
images, conflict resolution and explorer status switches were checked in the
same run. This emulates network state in desktop; it is not phone hardware testing.

Results and release bundle SHA-256: [obsidian-desktop.json](../artifacts/obsidian-desktop.json).

## Saved WebDAV contract checks

`node scripts/api-checks.mjs` runs the committed Postman collection against a new
isolated folder. **12 requests, 19 assertions passed, 0 failed; exit code 0.**
The checks cover nested ETag propagation, TXT reads, stale-write rejection and
non-overwriting moves, normal DELETE and subsequent absence. No account binding
or cloud event reporting is used. PUT, successful MOVE and GET validator presence
were also recorded; this NAS returned strong validators on all three operations.
Credentials are injected from ignored `.env` through a private temporary file,
which is removed afterward.

Collection: [opencloud-contract](../postman/collections/opencloud-contract).
Sanitized output: [postman.txt](../artifacts/postman.txt). The example hostname
in that output is a redaction; the requests actually targeted the NAS.

## Limits

- **Android and iOS hardware have not been tested.** The plugin uses portable
  Obsidian/browser APIs and its manifest allows mobile installation. A narrow
  desktop viewport is not a mobile-device test.
- Direct edits to NAS filesystem files were not exercised; remote edits used
  WebDAV. OpenCloud must index direct filesystem changes and propagate ETags.
- The first sync and a changed directory containing very many immediate children
  still require listing those children.
- The synchronization settings do not enable background operation after a
  mobile OS suspends Obsidian.
- File badges decorate Obsidian's core Files explorer. Alternative file-explorer
  plugins are not automatically decorated.
- Default bilateral document formats are MD/TXT/Canvas/Bases. Referenced
  attachments have a default download size/extension filter. Advanced rules may permit binary
  downloads; ordinary binary overwrites retain local backup copies (the explicit
  local reset creates none), while MD/TXT/Canvas/Bases writes
  use Obsidian's atomic text-processing API.
