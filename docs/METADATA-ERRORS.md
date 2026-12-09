# Missing parent ID on node

An HTTP 500 with this specific WebDAV error means OpenCloud could not read
metadata identifying the affected node's parent. It is not evidence that the
file was deleted. A successful parent listing can omit the same affected path.

In the live incident on 9 December 2026, OpenCloud 9.3.0 returned PROPFIND 500
and HEAD 500 for one reported note. A healthy neighboring note returned 207;
new nonexistent paths returned 404. After the user restarted the OpenCloud
container, the affected note returned PROPFIND 207, HEAD 200 and appeared in the
parent listing. All diagnosis used read-only requests. The original trigger
was not established, and a restart is not proof that underlying on-disk metadata
is intact in every similar incident.

Related upstream reports describe the same missing-parent error and metadata
cache/race problems:

- [OpenCloud issue 2604](https://github.com/opencloud-eu/opencloud/issues/2604)
- [OpenCloud issue 2821](https://github.com/opencloud-eu/opencloud/issues/2821)
- [Reva metadata locking fix 650](https://github.com/opencloud-eu/reva/pull/650)

Those reports establish relevant prior failures; they do not prove that this
installation has precisely the same original cause.

## Client behavior

The plugin recognizes only valid, bounded WebDAV error XML containing the known
missing-parent diagnostic. It shows a fixed explanation plus the method, relative
path and validated request ID; raw response bodies remain private.

It preserves the local file, old baseline and pending work. It does not retry the
same known metadata failure three times immediately or reduce HTTP concurrency
as though the NAS were overloaded. Multiple affected paths do not consume the
service-wide transient-failure budget. They remain pending while healthy files
continue. Existing polling backoff still prevents rapid repeated failed cycles.
After server recovery, normal synchronization reconciles each file under fresh
ETags; caches do not need to be cleared.

An affected folder listing still stops that discovery batch. Incomplete or failed
listings never authorize deletion. The plugin cannot recreate missing server
metadata safely from a client-side listing.

## Read-only verification

With the existing private `.env` and Postman CLI installed:

```sh
node scripts/diagnose-metadata.mjs 'Notes/example.md'
```

This runs the saved `postman/collections/opencloud-metadata` collection: root
metadata, parent listing, selected-file metadata. It performs no writes and keeps
credentials in a temporary ignored mode-600 file. Cloud event reporting is
disabled. The public report replaces real URLs and the selected path with
placeholders. A failed assertion produces a nonzero exit code; a 500 is not
reported as a successful metadata check.

The incident's post-restart result is recorded in
[metadata-diagnostic.txt](../artifacts/metadata-diagnostic.txt), with before/after
observations in [metadata-recovery.json](../artifacts/metadata-recovery.json).

## Server follow-up if the error returns

A normal restart of only the OpenCloud container cleared this observed incident.
For repeated failures, inspect the deployed OpenCloud version, logs for the
reported request ID, the actual file and its metadata/xattrs, relevant upload
sessions, and other applications writing into the same storage. These require
NAS/container administration access; WebDAV credentials do not supply it.

Do not reinterpret the error as 404 or force overwrites, delete nodes, clear
metadata stores or purge uploads to make the message disappear. A storage repair
requires knowing whether the remaining bytes and metadata exist on disk.
