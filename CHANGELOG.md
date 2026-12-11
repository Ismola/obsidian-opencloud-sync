# Changelog

## 0.1.18 — Hybrid event-driven synchronization — 2026-12-11

- Add authenticated, cancellable SSE detection using OpenCloud's built-in
  notification stream, with protocol framing, UTF-8 fragments and bounded retry.
- Add hybrid, realtime and polling-only modes, with safe polling-only migration
  for existing configurations and hybrid defaults for new installations.
- Coordinate local, remote, startup, lifecycle, manual and retry activations;
  retain activations received during an active synchronization or conflict action.
- Keep independent ETag safety reconciliation, adaptive/fixed polling and separate
  error cooldowns. Preserve existing transfer/conflict/deletion/recovery safeguards.
- Simplify the dashboard to status, actions, last sync with date/time and a compact screen-awake
  control. Show errors/conflicts when needed; keep diagnostics, rules, activity
  and recovery under Details, preserving its expanded state across updates.
- Add relevant detection settings and manual SSE retry within Details.
- Add source compatibility research, saved authentication checks, real HTTP SSE
  integration tests and large multi-client event/offline workloads.

Version 0.1.18 preserves existing configurations and file policies.
Historical release notes: <https://github.com/Ismola/obsidian-opencloud-sync/releases>.
