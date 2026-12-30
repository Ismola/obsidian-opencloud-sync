# OpenCloud Sync

An **Obsidian-only** plugin for fast, selective synchronization with your own
OpenCloud server. Supports desktop and mobile APIs without a companion server.

[![Watch the OpenCloud Sync overview](docs/images/presentation-preview.jpg)](docs/videos/opencloud-sync-presentation.mp4)

[Watch the 16-second overview](docs/videos/opencloud-sync-presentation.mp4) —
Spanish narration, 1080p. See two-way sync, selective file rules and referenced attachments.

## What it does

- Automatically uploads local edits after a short delay and checks for remote
  changes while Obsidian is open.
- Version 0.1.18 adds hybrid SSE detection with ETag safety
  reconciliation, optional adaptive polling and automatic fallback. Existing
  configurations keep fixed polling. See [remote detection](docs/SSE.md).
- Uses persistent **folder ETags**: an unchanged remote tree needs one metadata
  request, regardless of the number of cached notes.
- Transfers discovered notes before the full initial folder scan finishes,
  shows discovery progress, and resumes validated checkpoints after pausing.
- Synchronizes `.md`, `.txt`, `.canvas` and `.base` in both directions by default.
- Uploads and downloads attachments referenced by notes or Canvas, with a default
  10 MB per-file download limit, regardless of extension. Unreferenced NAS
  images, audio, videos and PDFs stay on the NAS.
- Lets you create ordered extension or regular-expression rules with **both
  ways**, **upload only**, **download only**, and **exclude** directions.
- Shows progress, request counts, uploads, downloads, recent activity and conflicts.
- Adds optional per-file synchronization icons to Obsidian's Files explorer.
- Preserves conflicting versions and offers explicit local/remote resolution.
- Requests untransformed downloads through proxies such as Cloudflare, preserving
  strong ETags and avoiding false version conflicts during large initial imports.
- Keeps credentials in the **Obsidian keychain** rather than plugin settings.

This is an independent plugin, not an official OpenCloud or Obsidian product.

When using Cloudflare, bypass edge caching for the WebDAV routes and avoid
browser challenges or content transformations on those routes. Downloads request
`Accept-Encoding: identity` and `Cache-Control: no-cache, no-transform`; the plugin
still verifies the exact strong origin ETag. It does not treat weak or missing
validators as safe. See [the reproduced tunnel issue and tests](docs/TESTING.md#cloudflare-download-validators-in-0115).

## Install

Open the [official community listing](https://community.obsidian.md/plugins/opencloud-sync),
select **Add to Obsidian**, then install and enable **OpenCloud Sync**.
You can also find it under **Settings → Community plugins → Browse**.

New entries can appear on the community website before they reach Obsidian's
in-app catalog. The catalog is mirrored periodically and cached separately.
If search or **Add to Obsidian** cannot find the plugin yet, use BRAT or the
manual installation below while the catalog catches up.

Alternatively, install with [BRAT](https://github.com/TfTHacker/obsidian42-brat),
using `ismola/obsidian-opencloud-sync`, or manually:

1. Download `main.js`, `manifest.json`, and `styles.css` from the
   [latest release](https://github.com/ismola/obsidian-opencloud-sync/releases/latest).
2. Put them in `<vault>/<config-directory>/plugins/opencloud-sync/`.
   The default configuration directory is `.obsidian`.
3. Reload Obsidian and enable **OpenCloud Sync** under community plugins.

Requires Obsidian **1.12.7+** and an OpenCloud server with folder ETag propagation,
conditional updates and `MOVE` with `Overwrite: F`. The connection checks these
write safeguards before syncing. Use a copied vault and a dedicated remote folder
for your first connection. Run one synchronization tool per vault.

## Connect

1. Create or choose the target folder in OpenCloud.
2. Enter the server URL, Space ID, username and remote folder in plugin settings.
   A Space WebDAV URL looks like:
   `https://cloud.example.com/remote.php/dav/spaces/storage-id$space-id/`.
   Use `/` as the remote folder to synchronize from the root of the Space.
3. Select or create your app token in the Obsidian keychain control.
4. Review the file rules, enable automatic synchronization, and select
   **Save and reconnect**.
5. Open the cloud ribbon button to see the dashboard.

The first sync discovers matching remote files and reconciles existing local
files. If both sides have different content without a common baseline, neither
version is silently overwritten: a conflict is shown instead.

## Remote change detection

The minimal dashboard shows status, actions, last sync with date/time and a compact screen-awake
control. Errors and conflicts appear when needed. Expand **Details** for connection
diagnostics, request counters, file rules, recent activity and NAS recovery.

**Settings → OpenCloud Sync → Remote change detection** provides **Hybrid —
SSE + Polling**, **Real-time — SSE**, and **Polling only**. New installations
default to hybrid; existing saved configurations retain fixed polling and their
current interval. SSE uses the existing app credential and OpenCloud's built-in
notification stream; no server service is installed.

When connected, events trigger incremental ETag checks and a safety reconciliation
runs every five minutes by default. Hybrid automatically polls when the stream
is unavailable and retries the connection. Realtime keeps safety checks but
does not enable frequent fallback polling. Local edits and manual sync work in
every mode. Adaptive polling slows down during inactivity; fixed polling retains
a predictable interval. Changes received during an active sync are retained for
a follow-up check.

Expand **Details** in the dashboard for the active mechanism, stream
state, last event/trigger/reconciliation, next check and fallback reason. Use
**Retry event connection** after checking a reported connection problem.
Streaming fetch can be affected by WebView CORS and proxy buffering. Mobile
suspension is handled by reconnect/reconciliation; continuous background sync
is not promised.

See [configuration, compatibility and troubleshooting](docs/SSE.md), the
[architecture diagram](docs/ARCHITECTURE.md) and [validation](docs/TESTING.md).
Available in version 0.1.18. Existing configurations retain polling until you
select Hybrid in settings.

## Reset local from NAS

Use **Reset local from NAS** under dashboard **Details**, or in settings, to
rebuild this device from an empty vault. After complete remote discovery it
permanently deletes **all local content**, including excluded/upload-only files,
hidden content, old conflicts and empty folders. **Only the active Obsidian
configuration directory and its ancestors are preserved**: plugin settings and
credentials remain available. No backup or local trash is created.

It then downloads the NAS files allowed by the current rules. Referenced-attachment
and download-size limits still apply. The reset never uploads, moves or deletes
anything on the NAS. It also clears the old synchronization baselines, so equal
local files are downloaded again rather than reused.

Incomplete discovery cannot start the destructive clearing phase. Pause, offline
periods and plugin restarts retain the recovery mode and full-reset intent,
including a separate marker if the main cache is corrupted. Finished downloads
can be retained after a restart; a final cleanup removes local-only content that
appeared during recovery. Normal two-way sync resumes only after completion.
This explicit reset applies even if ordinary deletion propagation is off.

Ordinary sync remains conservative: it preserves local-only/manual folders and
unsynchronized contents. Old synchronized folders confirmed absent from the NAS
are removed once physically empty. A delayed local index leaves a retryable job
instead of forgetting the folder; existing tracked orphan folders are repaired
once after upgrading to 0.1.19.

## File explorer status

Small icons beside each file show its OpenCloud state:

| Icon | Meaning |
| --- | --- |
| Green check | Synchronized with the last verified NAS version |
| Animated arrows | This file is transferring |
| Amber cloud with a slash | Not synchronized or awaiting verification |
| Warning triangle | Conflict requiring a choice in the dashboard |
| Gray minus | Excluded by file rules, including unreferenced attachments |

Hover over an icon for its text label. The indicators use cached sync metadata;
they make no additional NAS requests and do not read or hash file contents.
They show the last known state, rather than a guarantee about server changes
that have not been checked yet.

Use **File explorer status icons** in plugin settings to show or hide them, then
select **Save and reconnect**. This switch defaults to on, including upgrades.
It changes the display without changing which files synchronize.

![Per-file OpenCloud status in the Files explorer](docs/images/explorer-file-status.png)

## Rules and referenced attachments

Rules are evaluated in order; the **first match wins**. Everything unmatched is
excluded. Extensions are case-insensitive and comma-separated. Regexes match
the relative path, with `/` as the separator. Simple, portable expressions are
supported; backreferences, lookbehind and repeated groups are rejected.

| Match | Direction | Result |
| --- | --- | --- |
| Extensions `md,txt,canvas,base` | Both ways | Default notes and core-plugin data |
| Regex `.` (any other file) | Both ways + referenced only + 10 MB download limit | Default attachment behavior |
| Extensions `png,jpg` | Upload only + embedded only | Optional previous image policy |
| Regex `^Photos/` placed first | Exclude | Skips that entire remote subtree |
| Regex `\.(md\|txt)$` | Both ways | Alternative note rule |
| Regex `^Reference/` | Download only | Bring matching remote files to this vault |

Enable **Only referenced files** on a rule to sync attachments used in Markdown
links, embeds or frontmatter links, or Canvas file cards, group backgrounds and
text-card links. Newly downloaded notes can therefore bring their missing NAS
attachments automatically. Extension/regex matching still uses the first matching
rule, so an earlier exclusion or upload-only policy wins. Ordinary links count;
an attachment does not need to be embedded visually.

**Maximum download size (MB)** defaults to **10** for the attachment rule
(10 × 1,024 × 1,024 bytes per file). Set **0** for unlimited. The limit applies to
downloads, not uploads. Files above the limit remain on the NAS without blocking
notes; raising the limit fetches eligible files on the next check. The default
matches any referenced file, including ZIP, CSV and files without an extension.
Change its matcher to an extension list to restrict types, or use separate rules
for different size limits. Explicit upload-only rules continue to prevent downloads.

Relative, vault-root and percent-encoded paths, fragments and wiki aliases are
supported. A missing short filename is resolved against compact NAS names;
equally near ambiguous matches are skipped rather than guessed. External URLs
and links escaping the vault are never fetched. Removing a reference stops its
automatic transfers and preserves both copies. This feature does not evaluate
computed Base formulas, arbitrary HTML or links inside TXT files.

Old unmodified default policies are upgraded automatically. Custom rules keep
their order/directions, with a core-file fallback if space permits. Use **Restore
default rules** or enable the reference filter in your own attachment rule to
adopt the new policy with a custom setup. Filter changes preserve existing sync
baselines/conflicts; changing a size limit does not reset note synchronization.

Internal dot folders, the vault configuration directory, and
`OpenCloud sync conflicts/` are always excluded. Files inside excluded folders
are never treated as missing synchronized files.

## Conflicts and deletions

Conflicting local notes stay in place. A remote note copy is saved under
`OpenCloud sync conflicts/`, and the dashboard provides **Use local**, **Use remote**
and **Refresh** actions. Upload-only collisions never trigger a remote download;
they require explicit resolution. After a successful resolution, its auxiliary
copy is removed and empty generated folders are sent to Obsidian's configured
trash. The root conflict folder disappears when empty. Pending conflicts,
manual files and binary backups are preserved. Existing resolved copies from
older versions are cleaned on reconnect when their saved state is available.

The Conflicts section includes **Use all remote** (OpenCloud/NAS) and **Use all
local** (this device). One click applies that choice to all current conflicts,
including rows not currently shown. The panel displays progress, resolved/failed
counts and remaining errors. Files that changed since their recorded conflict,
files blocked by a rule and failed requests remain unresolved for review. Use
**Refresh** for one conflict or **Refresh all conflicts** for the whole list, then choose again. Refresh reads only those paths and does not rescan the vault. A stale resolution automatically updates its conflict snapshot and leaves it ready for the next choice. Pause retains completed
resolutions and unresolved conflicts. Transfers respect the configured concurrency;
state is checkpointed per 32 files and auxiliary copies are cleaned only after
successful resolutions are persisted. Long lists initially show 50 rows, with
**Show more conflicts** for individual review.

**Sync failure notifications** are enabled by default. Outside the active
dashboard, a seven-second Obsidian notice reports errors or files/folders that have
been retrying for at least a minute without transfer progress. **Open dashboard**
opens the details without interrupting the current note automatically. Ongoing
failures remind at most every five minutes; new incidents are limited to one
notice per minute. The setting can disable these notices. They are in-app notices,
not operating-system push notifications while Obsidian is suspended.

Deletion propagation is **off by default**. When enabled, it applies only to
two-way rules. Local note deletions send a normal WebDAV `DELETE`; OpenCloud
manages its own trash and retention. The plugin creates no new custom remote
trash copies and does not purge OpenCloud's trash. Archives made by earlier
versions are left intact. Remote note deletions use Obsidian's configured trash.
**Remote deletion limit** defaults to **0 (unlimited)**, including when upgrading
from older versions: large batches no longer pause synchronization by default.
Set a positive whole number to pause before applying a batch with more missing
NAS notes than that number. For example, `100` allows up to 100 missing notes
per sync; 101 pauses synchronization. Raise the limit or restore `0`, then
**Save and reconnect** to process pending deletions using the existing cache.
The limit applies only while **Propagate note deletions** is enabled and only
after complete discovery. Incomplete or failed listings never authorize deletion.
When deletion propagation is enabled, remote moves follow OpenCloud resource IDs.
An intact note is renamed locally without downloading its contents again. Offline
edits follow the note to its new location; if both sides edited it, the conflict
appears at that location. Existing destination files are preserved. Servers and
older cache entries without resource IDs use guarded download/deletion instead.
Large moves wait for complete discovery before applying deletions or uploading
edits from previously synchronized paths. New unsynchronized notes keep their
own paths.
After a remote folder move or deletion, obsolete synced folders are removed
locally from the deepest folder upwards, after complete discovery and a confirmed
remote absence. Both vault and physical contents are checked to preserve local
images, hidden files, unsynced notes and manual child folders. Empty folders use
Obsidian's recoverable trash, with no permanent recursive deletion. A file arriving
during cleanup remains recoverable. Empty folders still present on the NAS
are retained. Failed checks resume after reconnect or restart; unchanged polls
do not scan local folders or issue extra folder requests.

The dashboard lists the paths, HTTP operations and failed attempt counts for up
to ten pending files. HTTP 409/412 retries preserve the file queue and unrelated
caches. A moved ancestor is rechecked before recreating a missing upload folder,
so offline uploads do not remain stuck trying to create a child of a missing
parent. Persistent server errors remain visible and retry automatically.

The configured NAS was observed to ignore `If-Match` on DELETE. The plugin checks
the current ETag immediately before deletion and never blindly repeats an uncertain
delete, but that server cannot guarantee an atomic version-conditional deletion.
The diagnostic and its intentionally failing assertions are recorded in
[TESTING.md](docs/TESTING.md#delete-precondition-limitation-observed-in-0114).

The plugin does not provide end-to-end encryption or automatic trash retention.
Keep independent backups before enabling deletion propagation.

## Performance

The default remote check interval is **2 seconds**, local edit delay **600 ms**,
and maximum concurrent operations **4**. These can be changed in settings.

- An unchanged warm tree performs **one `PROPFIND Depth: 0`**.
- Intact moved subtrees reuse their directory metadata and rename local files.
  A 100,000-note, six-client synthetic workload and separate real-NAS tests cover
  complex moves, offline restarts and concurrent changes: [measurements](docs/PERFORMANCE.md).
- Concurrent `409`/`412` responses refresh only the affected file, preserving
  other directory caches. After three attempts, a still-changing file stays
  queued while other transfers continue. The dashboard shows pending retries.
- Identical concurrent edits and lost upload acknowledgements converge without
  creating false conflict copies. Different contents still require resolution.
- Remote-only edits reuse the cached local hash and need two verification reads
  instead of four. Local edit events still force hashing even if metadata matches.
- Folder creation is shared between concurrent workers. Server cooldowns are
  shared too; Pause interrupts retry waits immediately.
- Disconnects, timed-out requests and truncated downloads retain only the affected
  jobs while healthy transfers continue, with a bounded outage budget. Pending
  local deletions also follow remote moves; concurrent content edits stay conflicts.
- Interrupted creation uploads track their own temporary files for version-checked
  cleanup after reconnect/restart, without scanning other clients' staging files.
- HTTP 429/5xx responses automatically lower actual request concurrency. One
  failed file stays queued while others continue; widespread failures slow down
  retries. Errors show the method, relative path and request ID when available.
- MOVE and DELETE are reconciled after uncertain errors instead of being blindly
  repeated. Existing baselines and queued changes survive temporary server errors.
- Known **Missing parent ID on node** failures are identified as server metadata
  problems. Affected notes remain queued while healthy files continue. See
  [metadata diagnosis and recovery](docs/METADATA-ERRORS.md).
- **Keep screen awake** is on by default in the active sync dashboard. Switching
  to another tab or putting Obsidian in the background restores the normal screen
  timeout. Toggle it in the dashboard or plugin settings. The indicator reports
  unsupported devices or OS restrictions; it does not enable background syncing.
- Changed directory ETags guide bounded traversal into modified branches only.
- Local events and a startup stat comparison find edits; unchanged idle checks
  do not read or hash all notes, or rewrite the full state file.
- The first sync still needs to discover the tree and download eligible notes.
  A flat folder containing thousands of files must be relisted when it changes.
- During initial discovery, notes transfer after the root listing and then
  between bounded batches of folder listings. The dashboard distinguishes
  discovery from an empty transfer queue. Validated progress is checkpointed
  periodically and on Pause; a restart can repeat the unfinished batch.
- Choosing `/` means inspecting every non-excluded folder to find notes, even
  folders that happen to contain only images. Extension filters limit file
  transfers; a path exclusion such as `^Photos/` also skips that folder tree.
  Unselected NAS attachments retain only compact names for missing-link resolution;
  their full metadata/bodies are not retained in the global synchronized-file index.
  Previously synchronized attachments keep their baselines when a link is removed.
- Changes made directly on the NAS filesystem must first be detected by
  OpenCloud and reflected in its folder ETags. This plugin cannot detect changes
  the server itself has not indexed.
- Mobile operating systems suspend background apps. Synchronization runs while
  Obsidian is active, and resumes checks on returning to the app or reconnecting.
- When the browser reports offline, no NAS checks are sent. Pending paths are
  saved in a small separate queue without rewriting the full cache. Reconnecting
  wakes the existing engine; pending work also survives plugin reloads.
- Repeated connection failures back off from about 10 to 60 seconds with jitter.
  Going online or returning to Obsidian triggers an immediate check.

Observed measurements and test scope are recorded in
[the test report](docs/TESTING.md). Narrow desktop screenshots are not evidence
of Android or iOS hardware testing.

The [large-vault and multi-client report](docs/PERFORMANCE.md) compares 0.1.5
with 0.1.6, including 50,000 synthetic notes across six clients and 3,000 real
NAS notes across three engine clients. It also records the remaining cost of
large flat-folder listings rather than treating synthetic timings as NAS speed.

## Privacy and network use

An OpenCloud account and network access to your configured server are required.
The plugin sends WebDAV requests only to that server. There is no telemetry,
advertising, payment, external synchronization backend or companion daemon.

Only vault files matching your rules are transferred. The plugin stores local
file paths, hashes, timestamps, ETags and conflict information inside its own
configuration directory. Credentials are read from the Obsidian keychain.
The initial capability check creates and removes unique probe files in
`.opencloud-sync/probes/` inside your chosen remote folder. Safe new-file uploads
use `.opencloud-sync/staging/` and an atomic non-overwriting move.

The plugin does not access local files outside the vault. Development scripts
read the ignored repository `.env` only when explicitly run; `.env.example`
contains fictitious credentials.

## Development and tests

```sh
npm ci
npm run check
npm test
npm run build
```

The production bundle contains browser-compatible code and the Obsidian API;
Node APIs are confined to development scripts and tests.

For live NAS tests, copy `.env.example` to `.env`, enter a test app token and
retain the dedicated `/OpenCloud-Sync-Development-Test` prefix:

```sh
npm run test:live
```

This creates synthetic files only inside a new subfolder of the configured test
prefix. It defaults to 1,000 notes and 100 remote image fixtures. Set
`LIVE_NOTE_COUNT` to change the note count, up to 5,000. Do not point these tests
at a real vault. Fixtures are left in the test folder for review.

The real Obsidian desktop test is `scripts/obsidian-live.py`. It needs Python
`requests` and `websocket-client`, an installed `obsidian` executable, and a GUI
session. It creates a separate app profile and vault under ignored directories.
`OCS_ATTACHMENT_FIXTURE=1` checks native link syntax, Canvas/Bases, size limits
and core-note priority against a unique synthetic NAS fixture. The separate
`npm run test:attachments` runs the 50,000-note/three-client HTTP workload.
See [AGENTS.md](AGENTS.md) for repository rules.

## License

[MIT](LICENSE). The plugin is written independently; it is not a fork of MySync
or Remotely Save. Bundled XML parsing uses
[fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) under MIT;
see [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
