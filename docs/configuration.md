---
title: Configuration
description: Environment variables, excluded-folder rules, path behavior, and scan controls in Hypergram.
---

# Configuration

For source installs, Hypergram reads `.env` from the repository root and
validates it in `server/src/config/env.ts`.

In the default Docker Compose setup, the container uses the image's built-in
production defaults plus the mounted `./data/...` volumes. The source-install
`.env` file is not read directly inside the container unless you wire that in
yourself.

## Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | Must be `development`, `test`, or `production`. |
| `SERVER_PORT` | `4141` | Production Express port. Used by Docker and `pnpm start`. |
| `DEV_SERVER_PORT` | `4140` | Express server port during `pnpm dev`. |
| `DEV_CLIENT_PORT` | `4141` | Base Vite dev server port during `pnpm dev`. The client may fall forward through `4144`. The same range is allowed for non-production local-origin mutation checks. |
| `DATA_ROOT` | `./data` | Base directory for app-managed storage. Other storage paths default under it unless overridden. |
| `DATA_DIR` | unset | Optional alias that falls back into `DATA_ROOT` resolution when `DATA_ROOT` is absent. |
| `GALLERY_ROOT` | `./data/gallery` | Source media root. Hypergram scans below this path. |
| `GALLERY_EXCLUDED_FOLDERS` | unset | Comma-separated folder exclusion rules. Names match anywhere in the gallery tree; values with a slash match one exact relative path below `GALLERY_ROOT`. |
| `DB_DRIVER` | `postgres` | Database backend. Accepted values: `postgres`, `sqlite`. |
| `DATABASE_URL` | unset | PostgreSQL connection string. Required when `DB_DRIVER=postgres`. Example: `postgresql://user:pass@localhost:5432/hypergram?sslmode=disable`. |
| `DB_DIR` | `./data/db` | SQLite only, for development and tests. Directory for `gallery.sqlite`. Startup Dbmate migrations run against it automatically when the directory is available. Ignored when `DB_DRIVER=postgres`. |
| `THUMBNAILS_DIR` | `./data/thumbnails` | Generated thumbnail output root. |
| `PREVIEWS_DIR` | `./data/previews` | Generated preview output root. |
| `IMAGE_DETAIL_SOURCE` | `preview` | For image detail pages, use generated previews or stream originals. Videos ignore this flag. |
| `DERIVATIVE_MODE` | `eager` | Generate derivatives during scans or lazily on the first protected derivative request. |
| `LOG_VERBOSE` | `0` | Truthy values are `1`, `true`, `yes`, and `on`. |
| `SCAN_MEDIA_ERROR_MODE` | `skip` | `skip` reports supported-media scan failures and continues. `fail` aborts on the first such error. |
| `SCAN_DISCOVERY_CONCURRENCY` | `4` | Discovery concurrency, validated from `1` to `32`. |
| `SCAN_DERIVATIVE_CONCURRENCY` | `4` | Derivative concurrency, validated from `1` to `32`. |
| `FFMPEG_TRANSCODER_MODE` | `local` | The starting point for the external transcoder. `local` runs every ffmpeg job on this host. `remote` sends them to the transcoder agent. `auto` uses the agent when `FFMPEG_TRANSCODER_URL` is set. The Settings page overrides this. |
| `FFMPEG_TRANSCODER_URL` | unset | Base URL of the transcoder agent, e.g. `http://198.51.100.31:8787`. Required when `FFMPEG_TRANSCODER_MODE=remote`. |
| `FFMPEG_TRANSCODER_TOKEN` | unset | Shared secret sent to the agent as a bearer token. |
| `FFMPEG_TRANSCODER_ENCODER` | `auto` | `auto` lets the agent pick the encoder its hardware supports. `vaapi` and `software` force one. |
| `FFMPEG_TRANSCODER_OPERATIONS` | `video-preview` | The derivative kinds that may leave the host: a comma-separated list of `video-preview`, `video-thumbnail`, `animated-avif-preview`, `animated-avif-thumbnail`, `ai-audio`, or `*` for all of them. |
| `FFMPEG_TRANSCODER_FALLBACK` | `local` | `local` retries a failed remote job with the local ffmpeg. `off` lets the failure through. |
| `FFMPEG_TRANSCODER_MAX_UPLOAD_BYTES` | `536870912` | Sources larger than this stay on the local host. |
| `PUBLIC_DEMO_MODE` | `0` | When enabled, mutating API routes return `403` for read-only demo deployments. |
| `CSRF_TRUSTED_ORIGINS` | unset | Comma-separated extra browser origins allowed for mutating API requests. Useful behind reverse proxies or HTTPS terminators. |
| `VALKEY_URL` | unset | Connection string of a Valkey (or Redis-compatible) server used as the cache. Example: `valkey://127.0.0.1:6379`. Unset means the cache lives inside the server process. |
| `CACHE_KEY_PREFIX` | `hypergram:` | The prefix every cache key is stored under. Give every installation its own prefix when they share one cache server. |

## Cache

Some answers are expensive to compute and cheap to keep: how far the AI
queue has come, how many videos are waiting, the languages that are already
known. They are kept in a cache instead of being computed again for every
reader.

The cache has two backends, and the application does not have to know which
one it got:

| `VALKEY_URL` | What happens |
| --- | --- |
| unset | The cache lives inside the server process. It disappears when the server stops. |
| set | The cache lives in a Valkey (or Redis-compatible) server. It is shared by every process that points at the same server, and it survives a restart. |

A cache server that cannot be reached is not an error: the answers are then
kept inside the process until the server answers again. So the cache can be
turned on without changing the application.

```bash
# A cache server next to the app
apt-get install valkey-server
systemctl enable --now valkey-server

# The app uses it
VALKEY_URL=valkey://127.0.0.1:6379
```

Give every installation its own `CACHE_KEY_PREFIX` when several of them
share one cache server.

## Database backends
Hypergram supports two database backends selected by `DB_DRIVER`:

| Driver | Connection | Use case |
| --- | --- | --- |
| `postgres` (default) | `DATABASE_URL` connection string | Production deployments, large libraries, multi-process setups |
| `sqlite` | File at `<DB_DIR>/gallery.sqlite` | Local development, the test suite, throwaway installs |

Both drivers share the same migration set and repository interface. The PostgreSQL driver uses the `pg` Node.js client.

PostgreSQL is the database Hypergram is built for: it is what the Compose file starts, what the migrations are written for first, and what a production deployment should use. SQLite is the embedded fallback — it stays supported for development and for the test suite, and it is expected to be dropped once the last of those users are gone.

## SQLite concurrency and durability policy

An installation that runs with `DB_DRIVER=sqlite` stores its gallery index in SQLite. Every connection to that file applies the same explicit policy:

- `PRAGMA foreign_keys = ON`
- `PRAGMA busy_timeout = 5000`
- `PRAGMA journal_mode = WAL` for file-backed databases
- `PRAGMA synchronous = NORMAL` when WAL is active

The migration runner gets the same lock patience through the `_busy_timeout` parameter of its connection URL, so a startup migration waits for a lock the same way the runtime connection does.

If the database directory is unavailable and Hypergram falls back to an in-memory database, it does not force WAL mode.

At startup, the resolved journal mode is logged once. WAL is enabled on a best-effort basis: if the database filesystem cannot provide WAL, Hypergram logs the resolved journal mode and continues instead of assuming that WAL is active.

`busy_timeout` gives short overlapping writes up to five seconds to finish instead of failing immediately with `SQLITE_BUSY`. It does not make unlimited parallel writers safe. Run one Hypergram process against a database file at a time; do not treat WAL as a replacement for a networked database or as support for many application replicas.

### Filesystem and backup requirements

WAL depends on reliable shared-memory and file-locking behavior. Keep `DB_DIR` on a local filesystem inside the host, even when `GALLERY_ROOT` is mounted from a network share. Do not place the SQLite database on NFS or SMB-style storage unless that storage's locking behavior has been validated for SQLite.

While the app is running, SQLite may create `gallery.sqlite-wal` and `gallery.sqlite-shm` beside the database. Hypergram runs a truncating WAL checkpoint on shutdown and logs `SQLite WAL checkpoint incomplete` when another connection, such as a database viewer with an open read transaction, prevents the checkpoint from completing.

A main-file-only backup is safe only after every process and SQLite connection using the database has closed and the shutdown checkpoint has completed. When backing up the database:

- for a main-file-only copy, stop Hypergram, close every other tool or process using `gallery.sqlite`, and wait for shutdown to finish
- otherwise include `gallery.sqlite`, `gallery.sqlite-wal`, and `gallery.sqlite-shm` together from a stopped or consistently snapshotted filesystem
- never delete the WAL sidecars to force a main-file-only backup

If the shutdown log reports an incomplete checkpoint, keep the WAL sidecars with the database backup or close the remaining connections and let Hypergram checkpoint cleanly on a later shutdown. Do not copy only the main database file from an actively running process. `GALLERY_ROOT`, `DB_DIR`, `THUMBNAILS_DIR`, and `PREVIEWS_DIR` remain independent; moving media to network storage does not require moving the database with it.

## Database migrations

Migrations are managed with Dbmate and run automatically on startup before the server accepts requests. This happens for:

- Docker container startup
- `pnpm dev`
- `pnpm start`
- `pnpm rescan`

For source installs, run `pnpm migrate` to apply pending migrations without starting the rest of the app.

Fresh installs create the schema from the baseline migration. Existing installs apply any pending ordered migrations automatically on next startup.

SQLite migrations live in `server/db/migrations/sqlite/`. PostgreSQL migrations live in `server/db/migrations/postgres/`. Both sets are kept in sync.

## Access protection configuration

Shared-password protection is **not** configured in `.env`.

Instead:

- enable it from the Settings page
- Hypergram stores the password hash and session metadata in SQLite `app_settings`
- deleting or replacing the SQLite database resets the configured password protection state

The built-in auth model is a small role-based password gate for one app
instance, not a multi-user account system.

## Stories folders mode

Reserved stories behavior is **not** configured in `.env`.

Instead:

- Hypergram stores the current stories-folders mode in SQLite `app_settings`
- the Settings page exposes the toggle `Treat stories folders as normal app folders`
- the default mode is reserved stories, where `AppFolder/stories` powers avatar stories and highlight capsules
- turning the toggle on enables legacy behavior, where folders literally named `stories` remain ordinary app folders
- changing this setting requires a rescan because the indexed folder structure changes
- if the existing library already contains candidate `stories/` folders, Settings can show a migration decision card until you choose a mode

## Folder photo order default

The default app-folder photo order is **not** configured in `.env`.

Instead:

- Hypergram stores the current default order in SQLite `app_settings`
- `Settings -> General Settings` exposes `Newest First` and `Oldest First`
- the default is `Newest First`
- this setting changes app-folder grids and previous/next navigation inside the post viewer when browsing within a folder

## Nested folder title format

Nested folder title format is **not** configured in `.env`.

Instead:

- Hypergram stores the current nested-folder title preference in SQLite `app_settings`
- `Settings -> General Settings` exposes `Nested folder title format`
- available options are `Folder name only` and `Parent + folder name`
- the default is `Folder name only`
- this setting changes presentation only for nested app-folder titles
- renamed parent folders use their saved app title as the prefix when available
- it does not change scans, slugs, folder paths, or saved folder metadata

## Places setup

Offline places support is **not** configured in `.env`.

Instead:

- `Settings -> Places` can prepare the offline GeoNames dataset on demand
- `Settings -> Places` can rebuild place assignments for already indexed photos
- only photos with GPS EXIF metadata participate in place assignment
- the Places directory and place detail pages read from SQLite after that preparation work completes

## Excluded folders

Folder exclusions can come from two places:

- `GALLERY_EXCLUDED_FOLDERS` in `.env` or Docker Compose
- custom rules saved from `Settings -> General Settings`

Behavior:

- rules without a slash match folder names anywhere in the gallery tree, such as `@eaDir` or `thumbnails`
- rules with a slash match one exact relative folder path under `GALLERY_ROOT`, such as `Archive/cache`
- env-backed rules appear read-only in `General Settings`
- custom rules are stored in SQLite `app_settings` and can be changed at runtime
- after changing custom rules, run a full scan from `Settings -> Scan & Library` so already-indexed matches are soft-removed from the library

## Settings sections

The Settings sidebar is split into:

- `Scan & Library` for manual scans, thumbnail rebuilds, and library-index rebuilds
- `General Settings` for Home/Reels defaults, default folder order, nested folder title format, stories-folders mode, excluded folders, and any save-and-rescan notices tied to those app-wide rules
- `Places` for offline GeoNames preparation status and place-assignment rebuilds
- `Security & Access` for admin, viewer, and public-mode controls
- `System Status` for storage, index, and last-scan details

## Path resolution rules

- `DATA_ROOT` is the common fallback parent for the app's storage directories.
- If you set only `DATA_ROOT=/mnt/hypergram`, the default paths become `/mnt/hypergram/gallery`, `/mnt/hypergram/db`, `/mnt/hypergram/thumbnails`, and `/mnt/hypergram/previews`.
- Setting `GALLERY_ROOT`, `DB_DIR`, `THUMBNAILS_DIR`, or `PREVIEWS_DIR` overrides only that specific path.
- `DATA_DIR` is a legacy alias. It is used only when `DATA_ROOT` is unset.
- Relative paths are resolved from the repository root.
- Absolute paths are used as-is.
- Hypergram reserves `<DATA_ROOT>/scan-errors` for per-run full scan error reports.
- `THUMBNAILS_DIR` and `PREVIEWS_DIR` must be separate, non-overlapping directories.
- The scan-error report directory must not overlap `THUMBNAILS_DIR` or `PREVIEWS_DIR`.
- `THUMBNAILS_DIR` cannot contain `GALLERY_ROOT`.
- `PREVIEWS_DIR` cannot contain `GALLERY_ROOT`.
- `GALLERY_ROOT` only needs read access for scans and originals.
- `DB_DIR`, `THUMBNAILS_DIR`, and `PREVIEWS_DIR` must be writable.
- `<DATA_ROOT>/scan-errors` is created on demand and must be writable when skip mode produces scan reports.

When `DB_DIR` cannot be created or written, Hypergram logs the reason, skips
Dbmate for that process, and falls back to an in-memory SQLite database.

Hypergram normalizes path separators so the same rules work with POSIX-style and
Windows-style paths.

## Detail source and derivative timing

### `IMAGE_DETAIL_SOURCE`

Accepted values:

- `preview`
- `original`

Behavior:

- applies to image detail pages only
- `preview` keeps `/image/:id` on generated preview assets
- `original` makes image detail pages use `/api/originals/:id`
- does not change feed cards, folder grids, avatars, or other list surfaces
- does not change video default playback behavior

### `DERIVATIVE_MODE`

Accepted values:

- `eager`
- `lazy`

Behavior:

- `eager` generates thumbnails and previews during scans
- `lazy` still indexes metadata during scans, but missing files are generated on the first request to `/thumbnails/...` or `/previews/...` and then cached on disk
- lazy mode applies to thumbnails and previews
- lazy mode keeps derivative URLs deterministic because the stored asset-key derivative paths are still persisted in SQLite

### Recommended combinations

| Goal | Suggested config |
| --- | --- |
| Current behavior | `IMAGE_DETAIL_SOURCE=preview`, `DERIVATIVE_MODE=eager` |
| Lowest upfront processing for large libraries | `IMAGE_DETAIL_SOURCE=original`, `DERIVATIVE_MODE=lazy` |

### `SCAN_MEDIA_ERROR_MODE`

Accepted values:

- `skip`
- `fail`

Behavior:

- `skip` is the default
- `skip` reports supported-media failures during stat, metadata, derivative generation, and derivative-migration repair work, then continues scanning the rest of the library
- scans with skipped media finish as `completed_with_errors` instead of `completed`
- admin-facing scan details keep a short sample in SQLite and point to the full per-run report under `<DATA_ROOT>/scan-errors/`
- `fail` preserves fail-fast behavior for those same scan-time media errors
- this applies to supported media that actually reaches the scanner, including supported images and videos
- unsupported extensions, hidden or excluded paths, and files placed directly in `GALLERY_ROOT` are still ignored earlier and do not produce scan error reports

### Settings actions and lazy mode

- `Scan Library` always refreshes index metadata.
- `Rebuild Library Index` resets and rebuilds the SQLite-backed index. Existing sharded derivatives remain reusable when the same indexed rows survive the upgrade path.
- In `DERIVATIVE_MODE=lazy`, neither a normal scan nor `Rebuild Library Index` pre-generates missing thumbnails or previews.
- `Regenerate Thumbnails` remains a manual thumbnail and video-poster rebuild only. It does not rebuild previews.
- When `SCAN_MEDIA_ERROR_MODE=skip` records media failures, the admin Settings view shows the full report path for that scan.
- Runtime-only app-wide controls such as stories mode and excluded folders live under `Settings -> General Settings`, while the scan and rebuild actions live under `Settings -> Scan & Library`.

## Derivative layout upgrade

Recent versions store derivatives under sharded asset-key paths instead of
mirroring the gallery tree. Existing libraries migrate on the next full scan:

- current derivative paths use a single shard segment based on the first two hex characters of `asset_key`, such as `thumbnails/ab/<asset_key>.webp` and `previews/ab/<asset_key>.webp`
- old mirrored rows keep working until the migration runs
- the migration backfills `asset_key` and moves derivative files in place
- stored derivative paths are updated only when the destination file already exists
- if a legacy derivative still exists but the stored path is broken, the next full scan repairs it before falling back to regeneration
- after migration, full rescans can preserve the same indexed media identity across safe folder moves
- stale derivatives from soft-deleted files are cleaned up after the retention window on later successful full scans

## Live scan progress

Hypergram exposes live scan state in three places:

- `GET /api/status` includes the current viewer-safe `scan` snapshot alongside broader shell status
- `GET /api/scan-progress` returns the same viewer-safe scan payload on its own for lighter polling
- `GET /api/admin/scan-progress` returns the admin-detailed scan payload, including current file and folder detail when available

Scan phases behave as follows:

- `migration` is determinate and reports checked rows, moved files, repaired files, missing files, and asset-key backfills
- `discovery` reports discovered and processed folders and posts, but remains open-ended while the scanner is still finding additional folders
- `derivatives` is determinate and reports queued-versus-completed jobs plus generated thumbnails and previews
- completed runs can finish as `completed_with_errors` when `SCAN_MEDIA_ERROR_MODE=skip` records supported-media failures

## Managed path ignores

If your configured database, thumbnails, or previews directories live inside the
gallery tree, Hypergram computes their relative paths and excludes them from
discovery. The same ignore protection applies to `<DATA_ROOT>/scan-errors`.
That prevents generated files and scan reports from being re-indexed as source
media.

## Recommended local `.env`

`.env.example` groups the main runtime settings in the same order shown above.
Production runtimes still use `SERVER_PORT`, which defaults to `4141` unless
you override it in Docker Compose or at process start.

```bash
NODE_ENV=development
SERVER_PORT=4141
DEV_SERVER_PORT=4140
DEV_CLIENT_PORT=4141
DATA_ROOT=./data
GALLERY_ROOT=./data/gallery
GALLERY_EXCLUDED_FOLDERS=
DB_DIR=./data/db
THUMBNAILS_DIR=./data/thumbnails
PREVIEWS_DIR=./data/previews
IMAGE_DETAIL_SOURCE=preview
DERIVATIVE_MODE=eager
LOG_VERBOSE=0
SCAN_MEDIA_ERROR_MODE=skip
SCAN_DISCOVERY_CONCURRENCY=4
SCAN_DERIVATIVE_CONCURRENCY=4
PUBLIC_DEMO_MODE=0
CSRF_TRUSTED_ORIGINS=
```

## Telemetry (OpenTelemetry)

The application can report how it consumes its AI resources as OpenTelemetry
metrics and traces, so the numbers land in whatever the operator already runs -
an OpenTelemetry Collector, Prometheus, Grafana, a hosted backend - instead of
in a chart inside the app.

Telemetry is **off** unless one of the variables below is set. With no
exporter configured the cost is a function call and nothing leaves the
machine.

| Variable | Meaning |
| --- | --- |
| `TELEMETRY_ENABLED=1` | Turns telemetry on explicitly. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP endpoint for both metrics and traces, for example `http://collector:4318`. |
| `OTEL_METRICS_EXPORTER_OTLP_ENDPOINT` | OTLP endpoint for the metrics only. |
| `OTEL_TRACES_EXPORTER_OTLP_ENDPOINT` | OTLP endpoint for the traces only. |
| `OTEL_SERVICE_NAME` | Service name in the backend. Defaults to `hypergram`. |
| `OTEL_RESOURCE_ATTRIBUTES` | Extra resource attributes, for example `env=production,host=box`. |
| `OTEL_METRIC_EXPORT_INTERVAL` | How often the metrics are pushed, in milliseconds. Defaults to `15000`. |

The standard OpenTelemetry variables are honoured, so an existing Collector
configuration works without changes.

### Metrics

| Metric | Type | Labels | What it answers |
| --- | --- | --- | --- |
| `hypergram.ai.analyses` | counter | `provider`, `model`, `status` | How many analyses ran, and with which provider and model. |
| `hypergram.ai.analysis.duration` | histogram (ms) | `provider`, `model`, `status` | How long an analysis takes. |
| `hypergram.ai.stage.duration` | histogram (ms) | `provider`, `stage` | Where the time goes: `frames`, `audio`, `transcribe`, `llm`. |
| `hypergram.ai.tokens` | counter | `provider`, `model`, `direction` | How many tokens were spent, input and output. This is the number to watch for the budget. |
| `hypergram.ai.errors` | counter | `provider`, `error_kind` | Which failures happen and how often. |
| `hypergram.ai.queue.depth` | up-down counter | - | How much work is waiting. |
| `hypergram.ai.pauses` | counter | `provider`, `cause` | Why the queue stopped: `manual`, `upstream`, `rate_limit`, `usage_limit`, `upstream_quota`, `shared_plan`. |

The media and folder ids are deliberately **not** metric labels: they would
make every series unique and blow up the backend. They are attributes of the
`ai.analysis` trace instead, where they belong.

### Runtime metrics

The same pipeline also carries the metrics of the runtime: how long the
database takes, and how long the requests take.

| Metric | Type | Labels | What it answers |
| --- | --- | --- | --- |
| `hypergram.db.query.duration` | histogram (ms) | `dialect`, `operation`, `table`, `status` | How long the database takes, per operation and per table. |
| `hypergram.db.query.count` | counter | `dialect`, `operation`, `table`, `status` | How many queries run, and how many of them fail. |
| `hypergram.http.request.duration` | histogram (ms) | `method`, `route`, `status_class` | How long the API takes, per route. |
| `hypergram.http.request.count` | counter | `method`, `route`, `status_class` | How many requests are served, and how many fail. |

The statement itself is **not** a label - one series per statement would blow
up the backend. What is a label is the operation (`SELECT`, `INSERT`,
`UPDATE`, `DELETE`, `WITH`, ...) and the table, both bounded by the schema.

The `route` label is the route **template** (`/api/folders/:slug`), not the
path that was requested (`/api/folders/my-holiday`).

### Traces

Every analysis opens an `ai.analysis` span with the media id, the folder id,
the provider and the model. Every stage that ran opens a child span
(`ai.stage.frames`, `ai.stage.transcribe`, `ai.stage.llm`) with its duration,
so the cost breakdown can be read either from the histogram or from the
trace.

Every API request opens an `http.request` span, and every query that runs
during it opens a `db.query` child span with the operation, the table and the
duration. A trace is therefore the answer to "what was this request waiting
for?".

The full guide - how to connect a Collector, Prometheus or Grafana to this
data - is in [Telemetry](telemetry.md).

## Profiling (Pyroscope)

The application can also push **continuous profiles** of the Node.js process to
a Pyroscope server, which Grafana reads to draw the flame graphs. The flame
graph is the answer to "where does the time go?", where the metrics only say
how long.

Profiling is **off** unless `PYROSCOPE_SERVER_ADDRESS` says where the profiles
go. When it is off, the profiler is not even loaded.

| Variable | Meaning |
| --- | --- |
| `PYROSCOPE_SERVER_ADDRESS` | Address of the Pyroscope server, for example `http://198.51.100.254:4040`. Its presence turns the profiling on. |
| `PYROSCOPE_APPLICATION_NAME` | Name of the application in Pyroscope. Defaults to `hypergram`. |
| `PYROSCOPE_FLUSH_INTERVAL_MS` | How often the profiles are pushed, in milliseconds. Defaults to `60000`. |
| `PYROSCOPE_WALL_SAMPLING_DURATION_MS` | How long one profile covers, in milliseconds. Defaults to `60000`. |
| `PYROSCOPE_WALL_SAMPLING_INTERVAL_MICROS` | How often the stack is sampled, in microseconds. Defaults to `10000` (100 samples per second). |
| `PYROSCOPE_HEAP_PROFILING=1` | Also collects the allocation profile. It is expensive, so it is opt in. |
| `PYROSCOPE_BASIC_AUTH_USER` | User for a Pyroscope behind basic auth. |
| `PYROSCOPE_BASIC_AUTH_PASSWORD` | Password for a Pyroscope behind basic auth. |
| `PYROSCOPE_TENANT_ID` | Tenant, only for a Pyroscope with multi-tenancy on. |

The profiles carry the same resource attributes as the metrics (`env`, `host`),
so a profile and a metric of the same deployment are labelled the same way.

The full guide - how to connect it and how to read the flame graphs - is in
[Telemetry](telemetry.md).

## Concurrency tuning

`SCAN_DISCOVERY_CONCURRENCY` affects filesystem stat and metadata discovery work.
`SCAN_DERIVATIVE_CONCURRENCY` affects Sharp and FFmpeg jobs.

Practical guidance:

- Keep the defaults on smaller machines.
- Increase discovery concurrency only when storage is fast enough to benefit.
- Increase derivative concurrency only when CPU, RAM, and disk bandwidth can handle it.

## Gallery structure expectations

Hypergram ignores files placed directly in `GALLERY_ROOT`.

It indexes only folders that directly contain supported media:

```text
gallery/
  loose-file.jpg         # ignored
  trips/
    oslo/
      IMG_0001.jpg       # indexed folder
    berlin/
      notes.txt          # not indexed
```

In the default reserved-stories mode, Hypergram also treats
`AppFolder/stories` specially:

```text
gallery/
  AnimalPlanet/
    post-1.jpg          # indexed owner folder media
    stories/
      story-1.mp4       # avatar story set
      Lions/
        clip-1.mp4      # highlight capsule
        nested-1/
          clip-2.jpg    # still part of Lions
```

If you want folders literally named `stories` to remain ordinary app folders,
enable `Treat stories folders as normal app folders` in Settings and rescan the
library.

## Gallery root changes

Hypergram stores the last successful gallery root in `app_settings`.

When the configured gallery root changes and there is already indexed content,
Hypergram first validates whether the new root still matches the same indexed
library.

If every indexed file still exists under the new root with the same relative
path, size, rounded `mtime`, and extension:

- startup keeps using the existing index
- stored absolute source paths are refreshed to the current root
- originals, lazy derivatives, and later rescans use the new gallery root

If that validation fails, Hypergram marks the library as requiring a rebuild.
Until that rebuild happens:

- startup scanning is deferred
- manual rescans return `409`
- thumbnail rebuilds return `409`

Viewer-safe shell status comes from `GET /api/status`, with dedicated live scan
polling available from `GET /api/scan-progress`.

The current and previous gallery roots remain exposed only in
`GET /api/admin/stats`. Admin-only live scan file and folder detail is available
from `GET /api/admin/scan-progress` and from the `scan` field in
`GET /api/admin/stats`.
