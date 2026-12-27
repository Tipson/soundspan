# Imported playlist resync

Status: shipped (partial: stage 1 backend/API; owner opt-in UI and schedule management pending)

## Accepted scope

Minimal safe automatic refresh for URL-based playlist imports (Spotify, Yandex,
YouTube Music, Deezer). The feature is opt-in per completed import job and off
globally by default. It never overwrites manual playlist work: refresh is
append-only, idempotent, bounded and observable by administrators.

## Behavior

- Opt-in: `PUT /api/import/jobs/{jobId}/resync` sets `enabled` and an optional
  per-job interval (1–168 hours). Enabling requires an owned completed import
  whose created playlist still exists. Disabling records no further schedule.
- Baseline: the first successful run stores source positions in
  `ImportJob.resyncSnapshot` and leaves the playlist unchanged. Each later run
  compares the current source positions with that baseline and appends only
  keys not seen before in this job.
- Preservation: known positions are never deleted, reordered or re-added, so
  manual removals, reordering and track replacements persist. A new position
  resolving to a track already present in the playlist is skipped.
- Bounds: at most 2,000 source positions inspected and 100 new positions
  appended per run; at most 5,000 remembered keys before the job disables
  itself. Keys prefer ISRC, then native YouTube/Tidal id, then normalized
  artist/title plus duration, and long keys are hashed.
- Concurrency: a 15-minute lease on the job and the existing playlist mutation
  lock prevent overlapping runs; duplicate queue deliveries become no-ops.
- Failures: transient provider errors retry after one hour and increment the
  failure counter. Permanent errors (missing playlist, oversized source,
  history limit) clear `resyncEnabled` and keep only a bounded error code.
- Scheduling: the hourly `scheduler:import-resync` sweep on the maintenance
  lane enqueues due jobs on the `generic-import` queue only while
  `SystemSettings.importResyncEnabled` is true. `importResyncIntervalHours`
  provides the global default. A due-job reservation prevents another sweep
  from enqueueing the same job before the worker takes its lease. Turning the
  switch off stops new sweeps; already queued and owner-requested runs finish.
- Admin status: `GET /api/admin/import-resync` reports the switch, interval,
  supported sources, enabled/due counts, last success time and the twenty most
  recent failure rows with error codes only.

## Stage 2 plan

- Owner UI: show resync state and last success/error on an import job and expose
  an opt-in toggle with interval selection in the Imports activity view.
- Admin UI: add the global switch and default interval to system settings with
  Russian labels and clear explanation of append-only behavior.
- Verification: cover a real provider source key set, manual edit preservation
  on a live-like database, scheduler sweep with a running Redis worker, and
  admin status rendering in narrow and desktop layouts.
- Operations: decide retention for failure rows and add a metric for due jobs
  and resync outcomes beyond the existing error log entries.
- Resolution retry: decide whether a newly observed source position that
  resolved to nothing should stay retryable on later runs instead of being
  remembered as seen, while bounding repeated provider matching.
