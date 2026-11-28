---
title: Troubleshooting
description: Common Hypergram issues and the exact implementation details behind them.
---

# Troubleshooting

## The app says the library storage is unavailable

Hypergram checks the configured:

- gallery directory
- thumbnails directory
- previews directory

If any of those are unavailable, the UI reports the reason exposed by the
backend.

Check:

- the configured paths in `.env`
- whether those paths exist
- whether `DB_DIR`, `THUMBNAILS_DIR`, and `PREVIEWS_DIR` are writable by the current process
- whether `<DATA_ROOT>/scan-errors` is writable if you use `SCAN_MEDIA_ERROR_MODE=skip`

`GALLERY_ROOT` is scanned read-only. It does not need write access unless you
use delete actions that remove originals from the gallery.

## The database keeps resetting

If `DB_DIR` is unavailable, Hypergram falls back to an in-memory SQLite
database. That means indexed state disappears when the process stops.

Fix the configured database directory first.

## Startup reports `database is locked` and the app keeps loading

This is a SQLite lock error, and it only affects an installation that runs with
`DB_DRIVER=sqlite`. If it stops the API process, the development client may
also report `ECONNRESET` or `ECONNREFUSED` for `/api/` requests.

Close other Hypergram instances and database tools that have the same
`<DB_DIR>/gallery.sqlite` open, then restart Hypergram. A database viewer with
an unfinished read transaction can also block a write. Do not delete the
database or its journal files to clear a lock.

Hypergram allows up to five seconds for temporary SQLite locks during startup
migrations, startup schema checks, and normal database access. A persistent lock
can still prevent startup; close the process holding it before restarting.

File-backed databases use WAL mode with `synchronous=NORMAL`. While the app is
running, you may see `gallery.sqlite-wal` and `gallery.sqlite-shm` beside the
database. That is normal; a clean shutdown checkpoints and releases them. If
shutdown logs `SQLite WAL checkpoint incomplete`, another connection prevented
the checkpoint. Close that connection and restart and stop Hypergram, or keep
the WAL sidecars with any database backup. Do not delete those files to clear a
lock.

Keep `DB_DIR` on a local filesystem inside the host. WAL requires reliable
shared-memory and file-locking behavior, so avoid NFS, SMB, or other network
mounts for the database unless you have validated SQLite locking on that
storage. The gallery and generated derivative directories can still live on a
separate or network mount.

## Startup stops after an upgrade

Hypergram now runs pending SQLite migrations before it serves requests. If the
app stops during startup, check the server or container logs first.

Check:

- whether `DB_DIR` still exists and is writable
- whether the database volume or bind mount still points to the intended location
- whether the filesystem has enough free space for the database update

For source installs, you can rerun the migration step directly with:

```bash
pnpm migrate
```

## Nothing is being indexed

Start with the gallery structure rules:

- files directly inside `GALLERY_ROOT` are ignored
- hidden folders are ignored
- a folder is indexed only when it directly contains supported media

This will not be indexed:

```text
gallery/
  loose-file.jpg
  trips/
    oslo/
      notes.txt
```

This will be indexed:

```text
gallery/
  trips/
    oslo/
      IMG_0001.jpg
```

## Rescan returns a rebuild-required message

This happens when the configured gallery root no longer validates against the
existing indexed library.

If you moved the same library to a new location and every indexed file still
exists at the same relative path with the same size, mtime, and extension,
Hypergram refreshes stored source paths automatically at startup and keeps the
existing index.

Use Settings or `POST /api/admin/rebuild-index` only when the new root is a
different or incomplete library, or when relocation validation already failed.

## Places do not appear

Places are opt-in and only work for photos that already have GPS metadata.

Check:

- `Settings -> Places` has prepared the offline GeoNames dataset
- `Settings -> Places` has run `Rebuild place assignments`
- the source photos actually contain GPS EXIF coordinates

Videos and photos without GPS metadata do not appear in Places.

## I moved files into different folders and expected them to stay the same post

After the derivative-layout upgrade migration has completed, full rescans can
preserve the same indexed row, likes, and derivative paths for safe file moves.

Check:

- that a full scan has already completed since the upgrade
- that the moved file kept the same size and modification time
- that the old source path is genuinely gone, not duplicated

If a move is ambiguous, Hypergram falls back to the older delete-and-new
behavior to avoid matching the wrong file.

## Old thumbnails or previews are still on disk after files disappeared

Missing originals are soft-deleted first. Stale derivatives are cleaned up only
after the retention window on a later successful full scan.

That is intentional so temporary share outages or accidental moves do not
immediately delete cached derivatives.

## A scan failed or completed with errors on a corrupt or unreadable media file

Hypergram can now handle this in two different ways, depending on
`SCAN_MEDIA_ERROR_MODE`.

Default behavior:

- `SCAN_MEDIA_ERROR_MODE=skip` reports supported-media failures and continues scanning the rest of the library
- the completed run is marked `completed_with_errors`
- `Settings -> Scan & Library` shows the admin-only report path for that run
- the full per-run report is written under `<DATA_ROOT>/scan-errors/`

Strict behavior:

- `SCAN_MEDIA_ERROR_MODE=fail` stops on the first supported-media failure and marks the scan as failed

This applies to supported media that reaches scan processing, including
supported images and videos. Unsupported extensions, excluded folders, hidden
paths, and files placed directly in `GALLERY_ROOT` are still ignored before
this stage.

## Moments are missing and highlights appear instead

That is expected when the library does not have enough EXIF-backed timestamps.

Hypergram switches to Highlights unless it has:

- at least `24` indexed posts
- at least `18` EXIF-backed posts
- at least `30%` EXIF coverage

## A folder named `stories` stopped appearing as a normal album

That is expected when Hypergram is using the default reserved-stories mode.

In that mode, `AppFolder/stories` is reinterpreted as folder-story data instead
of a standalone app folder.

If you want folders literally named `stories` to remain ordinary app folders:

1. open `Settings -> General Settings`
2. enable `Treat stories folders as normal app folders`
3. save the change
4. run a scan from `Settings -> Scan & Library`

## A folder is still showing up after I excluded it

Folder exclusions can come from:

- `GALLERY_EXCLUDED_FOLDERS` in `.env` or Docker Compose
- custom rules in `Settings -> General Settings`

Check:

- rules without a slash match folder names anywhere in the gallery tree
- rules with a slash match one exact relative path below `GALLERY_ROOT`
- env-backed rules require a restart to change
- custom rules require `Save changes`, then a full scan from `Settings -> Scan & Library`

If the folder was already indexed before the rule existed, it will stay visible
until that scan finishes and soft-removes it from the index.

## Videos or animated AVIF files fail to index or generate previews

Check that both tools are installed and available on `PATH`:

- `ffprobe`
- `ffmpeg`

Hypergram uses them directly for supported video files and animated AVIF
image-sequence processing. Static AVIF files use the normal image path and do
not require these tools.

## A video opens from the original file instead of a generated preview

That is a normal optimization. Hypergram streams the original file directly
when the video is already suitable for browser playback under the current size
and codec rules.

See [Media Processing](/media-processing) for the exact conditions.

## The development watcher is not reacting

The watcher is not a permanent always-on background process for every startup
path. It is development-only and is started by the scan and rebuild flows.

If needed:

1. run a manual scan from Settings
2. make your filesystem change again

## Likes disappeared after a rebuild

That is expected for `Rebuild Library Index`. The rebuild resets the indexed
library tables, including `likes`.

Thumbnail-only rebuilds do not clear likes.

## The Grafana dashboard is empty

Three different things look like an empty dashboard, and they have three
different causes.

**Every panel is empty, with an error about the data source.** The
dashboards name the Prometheus data source by its UID, and every Grafana
gives it its own. Point the dashboard at the data source of this Grafana:

```bash
export DS_PROMETHEUS_UID=<uid of the Prometheus data source>
python3 deploy/grafana/set_datasource.py deploy/grafana/hypergram-ai.json
python3 deploy/grafana/set_datasource.py deploy/grafana/profiling.json
```

Then copy the files to the folder Grafana provisions from, as
[telemetry.md](telemetry.md#the-ready-made-dashboards) says.

**Only the panels of the requests are empty.** The request series exist only
for the routes that were really called, and the Collector drops a metric a
few minutes after its last call. The AI analysis worker talks to the
database, not to the API, so an idle browser means an empty row. The
*Requests in the last 15 min* panel of the profiling dashboard says whether
the API is being used at all.

**A panel shows no data although the metric is there.** The Collector
exposes what it received, so compare the two:

```bash
curl -s http://127.0.0.1:8889/metrics | grep hypergram_ai_analyses
```

If the metric is there and Grafana does not show it, the data source of the
dashboard is not the one that has the data. If it is not there, the
application is not pushing it: check that the service has the variables
(`systemctl show hypergram -p Environment`) and that the Collector is
running (`systemctl status otelcol`).

## Docs build fails

Use the root command:

```bash
pnpm build:docs
```

If it fails, check for:

- broken internal links
- invalid frontmatter
- mistakes in `docs/.vitepress/config.ts`

## The app still behaves oddly in development after frontend changes

The client actively unregisters previously installed service workers in
development. Reload once after startup if you previously visited a production
build from the same origin and the browser still has stale cached assets.
