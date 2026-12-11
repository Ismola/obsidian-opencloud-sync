# Remote detection: configuration, compatibility and diagnosis

Hybrid detection is available in version 0.1.18. Existing installations retain
fixed polling until the user selects another detection mode.

## Configuration

Open **Settings → OpenCloud Sync → Remote change detection**. Save with
**Save and reconnect**. File rules, credentials and the sync target are unchanged.

| Option | Behavior |
| --- | --- |
| Hybrid — SSE + Polling | Stream events while available; automatic polling fallback and SSE reconnection otherwise. |
| Real-time — SSE | Stream events and periodic safety checks; no frequent automatic fallback polling. Local, manual and pending-job retries still work. |
| Polling only | Existing WebDAV detection, with no SSE connection. |
| Fixed polling | Use **Remote check interval**, retaining the existing 1–300 second setting. |
| Adaptive polling | Use minimum/maximum bounds, each 1–3600 seconds. Reset activity after changes/reconnection. |
| Reconciliation interval | Independent safety ETag check, 30–86400 seconds; default 300. Mandatory in event modes. |
| Automatic event reconnection | Retry transient connections with jitter and bounded backoff. Authentication rejection waits for intervention/retry. |
| Sync on startup/reconnect/resume/focus | Control those lifecycle activations. Every established SSE connection still reconciles because delivery is not durable. |

New installations default to hybrid, adaptive polling (2–60 seconds), safety
reconciliation every 300 seconds and enabled lifecycle/reconnection switches.
Existing saved settings without `remoteDetection` migrate to **polling-only,
fixed**, preserving `pollSeconds`, the target, cache, conflict state and file
rules. Legacy focus activation remains off; visibility resume keeps its previous
check behavior. Saving an explicit detection choice persists it. Customized file filters
and transfer limits are never reset by changing detection mode.

Adaptive quiet intervals with the default bounds are 2 → 5 → 10 → 20 → 30 → 60
seconds. Normal idle adaptation is distinct from the existing 10–60 second
sync-error cooldown and the SSE reconnect policy. Actual requests cannot overlap
another coordinated engine operation. Busy transfer batches may retain the
existing core metadata observer; idle SSE mode does not run that observer.

## Authentication and transport

The endpoint is **GET `/ocs/v2.php/apps/notifications/api/v1/notifications/sse`**,
under the configured server base path. It is already part of OpenCloud's built-in
`sse` service; the plugin installs no service. The existing username and app
credential are read from Obsidian secret storage and sent as a UTF-8 HTTP Basic
Authorization header. No credentials, share tokens or account identifiers are
added to URL parameters. Cookies are omitted, redirects are rejected and TLS
validation is never bypassed.

Obsidian's official `requestUrl` response is a completed `ArrayBuffer`/text/JSON,
not a readable stream. It remains the WebDAV transport, bypassing browser CORS
as before. SSE instead uses browser `fetch`, `ReadableStream`, `TextDecoder` and
`AbortController`. Native `EventSource` has no custom Authorization-header option;
it is not used. There are no Node/Electron/OS imports or desktop-only transports.

Both transports retain the existing HTTPS requirement (loopback development
HTTP is allowed). A missing streaming API, rejected CORS preflight, wrong content type, authentication
error or connection failure never disables hybrid WebDAV fallback. A 200 HTML
login/Cloudflare Access page is not accepted as an event stream. Desktop success
does not establish mobile CORS behavior: WebView origin and reverse-proxy rules
can differ. Configure allowed origins on the actual SSE/proxy path if needed;
do not put tokens in URLs or disable TLS to work around restrictions.

## OpenCloud protocol verification

Inspected official source revisions:

| OpenCloud revision | Evidence scope |
| --- | --- |
| v1.0.0 | Endpoint and `AutoReplay = false` in source; basic file-event names. Not runtime-tested. |
| v4.0.11 | Same endpoint/no-replay; file-event names in source. Not runtime-tested. |
| v7.2.7 | Same endpoint/no-replay; space disable/delete events also present. Not runtime-tested. |
| v9.3.0 | Source inspection plus real installed NAS/native Obsidian checks. Metadata-change and space-enable events present. |
| main | Source cross-check only; not a released-version compatibility guarantee. |

The plugin previously declared no universal minimum OpenCloud release. Endpoint
availability in those snapshots is not a promise about every version or deployment:
services can be disabled and proxy/auth settings vary. Runtime negotiation and
fallback remain authoritative.

OpenCloud clientlog emits `postprocessing-finished`, `file-touched`,
`folder-created`, `item-renamed`, `item-moved`, `item-trashed`, `item-restored`,
`file-locked`, `file-unlocked`, `item-metadata-changed`, `space-disabled`,
`space-deleted` and other permission/space events in inspected 9.3.0 source.
Locks/unlocks only request a check if transfer work is pending. Favorite/public-link
notifications are not content changes. Unknown valid event kinds conservatively
check the configured root. Other-space moves are conservative because the payload
contains destination information, without a guaranteed source parent.

Typical JSON string fields are `itemid`, `parentitemid`, `spaceid`, `initiatorid`
and `etag`, plus optional sharing-related `affecteduserids`. Fields can be missing
or empty: trash events omit parent/ETag information; space events may contain only
space/initiator fields. They are hints, not download paths or deletion commands.
Multiple devices may share `initiatorid`, so it is never an exclusion criterion.

The handler explicitly disables stream replay. Its vendored SSE implementation
can parse `Last-Event-ID`, but that does not guarantee retention or replay when
`AutoReplay` is false. We do not send this header. IDs may be empty; deduplication
uses bounded content hints and exact matching validators when safe. Initial and
re-established streams always cause a normal incremental ETag reconciliation.

## Connection states and recovery

Expand **Details** in the dashboard to inspect the active mechanism,
stream state, last relevant event, last activation, last reconciliation, next
check, reconnect count and fallback reason, with localized dates and times. These values stay in memory. The
existing last successful sync and transfer/error UI are preserved. No credentials,
raw payloads or account/resource IDs are logged.

- `CONNECTING`/`RECONNECTING`: awaiting headers or retrying; hybrid polling remains active.
- `CONNECTED`: valid 200 event-stream with a readable body; safety checks remain scheduled.
- `POLLING`: explicitly chosen traditional mode.
- `POLLING_FALLBACK`: hybrid is using WebDAV while SSE is unavailable; expand for the reason.
- `UNSUPPORTED`: endpoint absent, wrong response type or missing streaming API.
- `ERROR`: credentials rejected or reconnection disabled after an interruption.
- `OFFLINE`: connectivity is unavailable; changes remain queued.
- `DISABLED`: paused/unloaded or detection suspended in the background.

Transient stream failures back off from 1 second to 60 seconds, with ±20% jitter
and a 60-second normal cap. Endpoint/type incompatibility waits at least a minute
before an automatic capability retry. A finite Retry-After can extend this wait
(up to one hour). 401/403 never cause automatic rapid credential retries. Use
**Retry event connection**, update the token and save, or reconnect when appropriate.
The response-header deadline is 30 seconds. Abort and reader cancellation release
resources on pause, mobile event-mode backgrounding, reconfiguration and unload;
late callbacks are ignored. Desktop and polling-only retain their previous
background behavior. Local changes still save the existing small pending queue
while offline or suspended; disabling network timers does not discard durability.

## Proxies, Cloudflare and mobile diagnosis

1. Inspect **Active mechanism**, **Event connection** and **Fallback reason**.
   In hybrid, WebDAV can continue even when the event connection cannot open.
2. If authentication is rejected, verify the selected secret and permissions.
   A successful WebDAV request alone does not prove that SSE/proxy auth permits
   the same credential. Do not paste secrets into logs or issue reports.
3. If the browser blocks the stream, inspect CORS on both the external proxy and
   SSE route, allowing the actual app origin and Authorization preflight. The
   source service has configurable `SSE_CORS_ALLOW_ORIGINS` and headers; proxy
   responses may differ. An unauthenticated OPTIONS response alone does not
   establish that the authenticated GET can be read by the WebView.
4. If the stream connects only after a change or repeatedly times out, inspect
   proxy buffering/compression and time-to-first-byte. An SSE path must flush
   incrementally and must not be cached. OpenCloud's documented
   `SSE_KEEPALIVE_INTERVAL` defaults to **0s**. Administrators can enable periodic
   comment heartbeats to help idle proxies; comments do not trigger sync. This
   plugin does not silently change the NAS configuration.
5. Cloudflare Access/login pages, buffering, idle disconnects and CORS errors are
   separate from the existing WebDAV representation/ETag safeguards. This change
   retains identity/no-transform downloads and exact strong-validator checks.
6. Foreground resume reopens detection and checks missed changes. iOS/Android may
   suspend the app and stream; no permanent background synchronization is promised.

Actual Linux Obsidian success does not validate Windows/macOS/iOS/Android hardware
or every Cloudflare configuration. Automated missing-stream/CORS/network failure
cases establish fallback behavior, not physical WebView/radio compatibility.

## Official sources

- [OpenCloud 9.3.0 SSE handler](https://github.com/opencloud-eu/opencloud/blob/v9.3.0/services/sse/pkg/service/service.go)
- [Clientlog event mapping and payload construction](https://github.com/opencloud-eu/opencloud/blob/v9.3.0/services/clientlog/pkg/service/service.go)
- [FileEvent schema](https://github.com/opencloud-eu/opencloud/blob/v9.3.0/services/clientlog/pkg/service/events.go)
- [Proxy routes](https://github.com/opencloud-eu/opencloud/blob/v9.3.0/services/proxy/pkg/config/defaults/defaultconfig.go)
- [App credential authenticator](https://github.com/opencloud-eu/opencloud/blob/v9.3.0/services/proxy/pkg/middleware/app_auth.go)
- [SSE environment configuration](https://docs.opencloud.eu/docs/dev/server/services/sse/environment-variables/)
- [OpenCloud releases](https://github.com/opencloud-eu/opencloud/releases)
- [Official Obsidian network API types](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
- [MDN EventSource API](https://developer.mozilla.org/en-US/docs/Web/API/EventSource)
- [MDN CORS](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS)
