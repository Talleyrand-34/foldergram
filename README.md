<div align="center">

<a href="https://github.com/Talleyrand-34/hypergram">
  <img src="client/public/github_banner.png" alt="Hypergram" />
</a>
<br /><br />
<a href="https://github.com/Talleyrand-34/hypergram">
  <img src="client/public/favicon.svg" width="80" alt="Hypergram Logo" />
</a>

# Hypergram

**Self-hosted, Postgres-backed, AI-aware gallery for your local folders.**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg?style=flat-square)](https://www.gnu.org/licenses/agpl-3.0)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-336791?style=flat-square&logo=postgresql)](https://www.postgresql.org/)
[![Node.js Version](https://img.shields.io/badge/Node.js-22%20LTS-green?style=flat-square&logo=nodedotjs)](https://nodejs.org/)
[![Vue 3](https://img.shields.io/badge/Vue.js-3-4fc08d?style=flat-square&logo=vuedotjs)](https://vuejs.org/)
[![Fork of Foldergram](https://img.shields.io/badge/Fork%20of-Foldergram-a951ab?style=flat-square)](https://github.com/foldergram/foldergram)

[Installation](#installation) • [Configuration](#configuration) • [Plugins](#plugins) • [Tech Stack](#tech-stack) • [Credits](#credits-and-license)

</div>

---

> ### Hypergram is a fork of [Foldergram](https://github.com/foldergram/foldergram) by Sajjad Ali
>
> Hypergram keeps Foldergram's frontend and self-hosted, local-first philosophy, and
> changes the direction underneath it. This is a **modified version**: the files here
> have been changed since the upstream release, and the changes are tracked in this
> repository's history.
>
> Upstream Foldergram is the work of [Sajjad Ali](https://github.com/foldergram) and
> is licensed under the **AGPL-3.0**. Hypergram is a derivative work under the same
> license — see [Credits and License](#credits-and-license).

## What Hypergram adds

| | Foldergram (upstream) | Hypergram |
|---|---|---|
| **Database** | SQLite by default, PostgreSQL optional | **PostgreSQL is the default and the supported production path** |
| **AI video analysis** | — | **A background pipeline that watches, analyses and enriches every video** |
| **Instagram** | — | **A scheduled sync that mirrors saved posts and collections into the library** |
| **Focus** | A faithful, minimal local gallery | **Same UI, tuned for throughput, observability and extensibility** |

Concretely:

- **Postgres-first.** The Compose file brings up PostgreSQL 16 with a healthcheck and
  waits for it. Migrations exist for both dialects and run automatically on boot.
  SQLite is still there for the test suite and for throwaway installs, but it is not
  the shape Hypergram is built for.
- **AI video analysis.** Every indexed video is queued for a background worker that
  extracts frames and 16 kHz mono audio, sends them to a configurable AI gateway, and
  stores `{summary, domains, tags, transcript, language, sentiment}` on the row. The
  pipeline is paced by the provider's own plan, so a shared quota is never burned
  faster than it refills.
- **Instagram integration.** A plugin replaces the hand-run `gallery-dl` script: it
  downloads a saved-posts feed straight into the gallery, hands the new files to the
  scanner, mirrors Instagram's named collections into library collections, and polls
  on a schedule you set from the Web UI.
- **Efficiency and headroom.** Pre-computed counts instead of `COUNT` on hot paths,
  sharded derivatives keyed by asset key, a plan-aware worker pool, a shared cache
  layer, and OpenTelemetry traces with a Pyroscope flame graph attached. The point is
  that the app stays fast when the library is large and the machine is small.

## Features

- **Instagram-inspired UI:** a familiar feed layout, dedicated app folders
  (profiles), a video-only `/reels` queue and a media viewer.
- Home feed with `Recent`, `Rediscover`, and `Random` modes.
- A dedicated `/reels` route with a video-only queue. Settings can default it to
  `Recommended`, `Recent`, or `Random`.
  - Playback speed selector cycling ×1 → ×2 → ×3 → ×1, persisted across videos.
  - Save-to-collection bookmark in the action rail on both mobile and desktop.
  - Keyboard shortcuts: `↑` / `↓` previous/next, `Space` play/pause, `=` cycle speed.
- Post viewer keyboard shortcuts: `←` / `→` previous/next, `Space` play/pause,
  `=` cycle speed (videos).
- A top rail that shows `Moments` when capture-date coverage is strong, or
  `Highlights` when it is not.
- Library browsing with fuzzy App Folder search, sorting, delete actions, and infinite
  scroll. Header totals reflect the full index, not just the loaded page.
- App Folder pages with a posts grid and a folder-specific `Reels` tab when videos
  exist.
- Shared likes for signed-in admin/viewer sessions, plus browser-local favorites in
  public mode.
- Image and video support. Compatible MP4 originals are served directly for detail
  playback without transcoding; other videos transcode lazily on first request.
- Parallel folder scan processing and derivative generation via
  `SCAN_DISCOVERY_CONCURRENCY` and `SCAN_DERIVATIVE_CONCURRENCY`.
- **PostgreSQL by default**, SQLite available for development and tests, selected by
  `DB_DRIVER`.
- Original-media download controls on home feed cards, post detail, and stories,
  alongside open-original actions.
- Optional role-based local access with admin, viewer, and public browse modes.
- Settings split into `General Settings` for Home/Reels defaults, language selection,
  stories mode, and excluded folders, plus `Scan & Library` for scan and rebuild
  actions.
- Phase-aware scan progress for first indexing, derivative migration, and rebuilds.
- A web app manifest plus production service worker registration.
- A debounced filesystem watcher in development mode only.
- No multi-user accounts, cloud sync, uploads, comments, messaging, notifications, or
  remote APIs.

## How It Works

Hypergram maps directly to your filesystem:

1. **App Folders:** Any non-hidden folder under `GALLERY_ROOT` that directly contains
   supported media becomes one indexed App Folder.
2. **Posts:** Each supported image or video directly inside that folder becomes one
   indexed post.
3. **Nested folders stay separate:** Nested local folders are not merged into their
   parent App Folder. If a nested folder directly contains supported media, it becomes
   its own App Folder with parent folder name in the route
   (e.g. /folder/parent-nested).
4. **Root files are ignored:** Files placed directly in `GALLERY_ROOT` are ignored.

Runtime reads come from the database and generated derivatives, not from live
filesystem scans on every request. Folder post counts and global totals are stored as
pre-computed columns and key-value settings, keeping status and library reads fast
regardless of library size.

Generated derivatives are stored under stable asset-key shards instead of mirroring
source folders. Existing libraries stay readable during upgrade, then migrate in place
on the next full scan. During that upgrade, Hypergram keeps stored paths pointed at
files that already exist, repairs surviving legacy derivatives where possible, and
lets later folder moves preserve the same indexed media identity and reuse existing
thumbnails/previews.

### Supported Formats

- **Images:** `.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`, `.avif`
- **Videos:** `.mp4`, `.mov`, `.m4v`, `.webm`, `.mkv`

Animated image files keep animation in the post viewer preview and home feed cards.
Folder/profile grids and other thumbnail surfaces remain static. Static AVIF files
stay on the normal image pipeline; animated AVIF image sequences generate static WebP
thumbnails and animated WebP previews.

For source installs, video support and animated AVIF image-sequence processing require
`ffmpeg` and `ffprobe`. The Docker image installs them inside the container.

## Installation

### 🐳 The Easy Way (Docker - Recommended)

This is the recommended path for most users. It uses the pre-built GitHub Container
Registry (GHCR) image and brings up PostgreSQL with it.

1. Create a folder for Hypergram and move into it:

```bash
mkdir hypergram
cd hypergram
```

2. Download the Compose file:

```bash
wget -O docker-compose.yml https://raw.githubusercontent.com/Talleyrand-34/hypergram/main/docker-compose.yml
```

3. Create your first gallery folder:

```bash
mkdir -p data/gallery/example-album
```

4. Move a few photos or videos into `data/gallery/example-album/` to create your first
   indexed App Folder.
5. Start the containers:

```bash
docker compose up -d
```

The Compose file starts PostgreSQL 16, waits for it to pass its healthcheck, and only
then starts Hypergram against it. Container startup runs pending migrations
automatically before the app opens the library database.

6. Open `http://localhost:4141`.

In Docker, Hypergram runs in production mode and the app inside the container listens
on `4141`. If you need a different host port, change the left side of `4141:4141` in
[`docker-compose.yml`](docker-compose.yml).

The shipped Compose file includes `IMAGE_DETAIL_SOURCE: preview` and
`DERIVATIVE_MODE: eager`.

If you want lazy derivatives or original-backed image detail pages in Docker, edit
those values in `docker-compose.yml` before starting the container.

If you want Docker to skip unwanted source folders from the first scan, add
`GALLERY_EXCLUDED_FOLDERS` under the Compose `environment:` block. For example:

```yaml
GALLERY_EXCLUDED_FOLDERS: "@eaDir,thumbnails,Archive/cache"
```

For an optional read-only public demo in Docker, add `PUBLIC_DEMO_MODE: "1"` under
the Compose `environment:` block. If the browser-visible origin differs from the
upstream Node host, also set `CSRF_TRUSTED_ORIGINS` to that public origin.

### If You Already Cloned This Repository

The repository includes:

- [`docker-compose.yml`](docker-compose.yml) for the GHCR image and PostgreSQL
- [`docker-compose.local.yml`](docker-compose.local.yml) as a local-build override

To build locally from source instead of pulling from GHCR, run:

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build
```

This command uses the same runtime settings and volumes, but builds the image locally
from the repository `Dockerfile`.

### Run from Source

> **Note:** This repository is set up as a workspace. **`pnpm` is preferred** for the
> best development experience, but standard `npm` is also supported if you prefer the
> default Node toolchain.

Requirements:

- Node.js 22
- `npm` or `pnpm`
- PostgreSQL 16 (or Docker, to run it)
- `ffmpeg` and `ffprobe` if you want video support or animated AVIF image-sequence
  processing outside Docker

1. Clone the repository:

```bash
git clone https://github.com/Talleyrand-34/hypergram.git
cd hypergram
```

2. Create your local env file:

```bash
cp .env.example .env
```

The example file already points at PostgreSQL. Adjust `DATABASE_URL` to match your
server, or set `DB_DRIVER=sqlite` if you want an embedded database for a quick look.

3. Install dependencies:

```bash
pnpm install
# or
npm install
```

4. Start the development workspace:

```bash
pnpm dev
# or
npm run dev
```

`pnpm dev`, `pnpm dev:server`, and `pnpm start` run pending migrations automatically
before the server boots. Use `pnpm migrate` if you want to apply pending migrations
without starting the app.

Development ports:

- Client: prefers `http://localhost:4141` and automatically uses the next free port up
  to `4144`
- API: `http://localhost:4140`
- Docs: `http://localhost:4145`

The Vite client stays within the reserved `4141-4144` range in development, so it can
move off `4141` without colliding with the API or docs ports.

If you only want part of the workspace, use:

- `pnpm dev:server`
- `pnpm dev:client`
- `pnpm dev:docs`

For a production build from source:

```bash
pnpm build
pnpm start
# or
npm run build
npm start
```

Then open `http://localhost:4141`.

## Configuration

Default paths come from [`.env.example`](.env.example):

```text
data/
  ├─ gallery/       # Original source media
  ├─ db/            # SQLite only (data/db/gallery.sqlite)
  ├─ thumbnails/    # Generated thumbnails and poster images, sharded by asset key
  └─ previews/      # Generated previews, sharded by asset key
```

`GALLERY_ROOT` only needs read access. `THUMBNAILS_DIR` and `PREVIEWS_DIR` must be
writable, as must `<DATA_ROOT>/scan-errors`, which is created on demand when scan
mode produces scan reports.

| Variable                      | Default             | Description                                                               |
| ----------------------------- | ------------------- | ------------------------------------------------------------------------- |
| `NODE_ENV`                    | `development`       | Runtime mode.                                                             |
| `SERVER_PORT`                 | `4141`              | Production Express port.                                                  |
| `DEV_SERVER_PORT`             | `4140`              | Express server port during `pnpm dev`.                                    |
| `DEV_CLIENT_PORT`             | `4141`              | Base Vite client port during `pnpm dev`. The client may use up to `4144`. |
| `DATA_ROOT`                   | `./data`            | Root directory for app-managed storage.                                   |
| `GALLERY_ROOT`                | `./data/gallery`    | Root directory scanned for App Folders.                                   |
| `GALLERY_EXCLUDED_FOLDERS`    | empty               | Comma-separated folder exclusion rules such as `@eaDir,Archive/cache`.    |
| `DB_DRIVER`                   | `postgres`          | Database backend. `postgres` for production, `sqlite` for development and tests. |
| `DATABASE_URL`                | unset               | PostgreSQL connection string. Required when `DB_DRIVER=postgres`. Example: `postgresql://user:pass@localhost:5432/hypergram?sslmode=disable`. |
| `DB_DIR`                      | `./data/db`         | SQLite only. Database directory. Startup migrations target `<DB_DIR>/gallery.sqlite`. Ignored when `DB_DRIVER=postgres`. |
| `THUMBNAILS_DIR`              | `./data/thumbnails` | Generated thumbnail output directory.                                     |
| `PREVIEWS_DIR`                | `./data/previews`   | Generated preview output directory.                                       |
| `IMAGE_DETAIL_SOURCE`         | `preview`           | For image detail pages, use generated previews or stream originals.       |
| `DERIVATIVE_MODE`             | `eager`             | Generate derivatives during scans or lazily on first request.             |
| `LOG_VERBOSE`                 | `0`                 | Truthy values are `1`, `true`, `yes`, and `on`.                           |
| `SCAN_MEDIA_ERROR_MODE`       | `skip`              | Use `skip` to report supported-media failures and continue, or `fail`.    |
| `SCAN_DISCOVERY_CONCURRENCY`  | `4`                 | Folder discovery concurrency, `1`–`32`.                                   |
| `SCAN_DERIVATIVE_CONCURRENCY` | `4`                 | Derivative generation concurrency, `1`–`32`.                              |
| `PUBLIC_DEMO_MODE`            | `0`                 | When enabled, all API mutations become read-only and return `403`.        |
| `CSRF_TRUSTED_ORIGINS`        | empty               | Comma-separated extra browser origins allowed for mutating API requests.  |

`DATA_ROOT` is the base path for the app's local storage layout. If you set only
`DATA_ROOT`, Hypergram defaults the other storage paths to `<DATA_ROOT>/gallery`,
`<DATA_ROOT>/db`, `<DATA_ROOT>/thumbnails`, and `<DATA_ROOT>/previews`. Set individual
paths only when you need a non-standard layout. Per-run full scan error reports are
written under `<DATA_ROOT>/scan-errors/` when a scan records supported-media failures.

### PostgreSQL

Set `DB_DRIVER=postgres` and `DATABASE_URL` to a standard connection string. `DB_DIR`
is unused in that mode. Startup migrations run against the PostgreSQL database
automatically, the same as SQLite.

The shipped Compose file already does this for you. For a bare server, create the
database and point the app at it:

```bash
createuser hypergram --pwprompt
createdb hypergram --owner hypergram
```

### Excluded Folders

- Use `GALLERY_EXCLUDED_FOLDERS` to skip unwanted source folders during discovery and
  rescans.
- Rules without a slash match a folder name anywhere in the gallery tree, such as
  `@eaDir` or `thumbnails`.
- Rules with a slash match one exact relative folder path beneath `GALLERY_ROOT`, such
  as `Archive/cache`.
- The Settings sidebar separates app-wide preferences into `General Settings`. That
  section includes the instant language selector plus saved app-language default, the
  stories-folders toggle, Home/Reels defaults, and the excluded-folder editor.
- `General Settings` can add or remove custom exclusion rules at runtime. Env-backed
  rules stay read-only there and still require a restart to change.
- After changing excluded folders or stories mode in `General Settings`, run a full
  library scan from `Scan & Library` so previously indexed folders are soft-removed or
  reclassified correctly.

### Detail Media and Derivative Timing

- `IMAGE_DETAIL_SOURCE=preview` keeps image detail pages on generated previews.
- `IMAGE_DETAIL_SOURCE=original` makes image detail pages stream `/api/originals/:id`.
- `DERIVATIVE_MODE=eager` generates thumbnails and previews during scans.
- `DERIVATIVE_MODE=lazy` indexes metadata during scans, then generates missing files
  the first time `/thumbnails/...` or `/previews/...` is requested and caches them on
  disk.
- `SCAN_MEDIA_ERROR_MODE=skip` reports supported image and video processing failures,
  skips those files, and lets the scan finish as `completed_with_errors`.
- `SCAN_MEDIA_ERROR_MODE=fail` preserves fail-fast behavior for those same scan-time
  media errors.
- When a scan records skipped media failures, Hypergram stores a short sample in the
  database, writes the full per-run report under `<DATA_ROOT>/scan-errors/`, and shows
  that report path in the admin Settings view.

These flags are independent:

- feed cards, folder grids, avatars, and other list surfaces still use generated
  derivatives
- `IMAGE_DETAIL_SOURCE` affects images only; videos still default to preview playback
- `Rebuild Library Index` refreshes the database-backed index; in lazy mode it does not
  pre-generate missing derivatives
- `Regenerate Thumbnails` remains a manual thumbnail and video-poster rebuild only; it
  does not rebuild previews

### Remote Transcoding

A container has no GPU, and a video preview is a full transcode. The transcoder agent
runs the heavy ffmpeg work on another host that does have one:

- turn it on in **Settings → General → External transcoder**: agent address, shared
  secret, encoder and how much work may leave the host
- the agent falls back to `libx264` when its GPU cannot handle a codec, and Hypergram
  falls back to the local ffmpeg when the agent is down
- the page shows whether the agent answers and with which GPU

The environment variables (`FFMPEG_TRANSCODER_URL` and friends) are the starting point:
a deployment that sets them works out of the box, and the Settings page shows those
values until it is saved.

The agent is a single file with no dependencies — see
[`services/transcoder/README.md`](services/transcoder/README.md).

### Access Protection

Access protection is configured from the Settings page, not from `.env`.

The current implementation supports:

- `admin` sessions with full access
- `viewer` sessions with shared likes but no Settings, Trash, scans, rebuilds, or
  delete actions
- `anonymous` public sessions with browse-only access and browser-local favorites
- `viewer_access_mode=off` for admin-only access
- `viewer_access_mode=password` for a separate viewer password
- `viewer_access_mode=public` for anonymous browsing plus admin unlock from `More`

Hypergram stores one-way password hashes plus signed session metadata in the
database. In public mode, anyone who can reach the app can browse immediately,
favorites stay in the current browser only, and admins can elevate back into full
access from `More` with the admin password.

### Public Demo Deployments

To run Hypergram as a public read-only demo, set the following in `.env`:

```env
NODE_ENV=production
PUBLIC_DEMO_MODE=1
CSRF_TRUSTED_ORIGINS=https://hypergram.example.com
```

`PUBLIC_DEMO_MODE=1` blocks every `POST`, `PUT`, `PATCH`, and `DELETE` request under
`/api`, including future routes. `CSRF_TRUSTED_ORIGINS` is only needed when the
browser-visible origin differs from the upstream Node host seen by Express, such as
behind a reverse proxy or HTTPS terminator.

## Plugins

Plugins are loaded from `plugins/<name>/manifest.json` and their `entry` (default
`dist/index.js`). Routes land under `/api/plugins/<name>`.

### AI analysis (`plugins/ai-analysis`)

A background pipeline that turns indexed videos into structured knowledge.

```
scanner-service indexes a video
        │
        ▼
plugin host fires "video.indexed"
        │
        ▼
the plugin marks the row pending
        │
        ▼
a background worker picks it up, one at a time
        │
        ▼
extract frames + 16 kHz mono audio
        │
        ▼
POST /v1/chat/completions   (vision: frames + transcript → JSON)
POST /v1/audio/transcriptions  (speech-to-text: audio → transcript)
        │
        ▼
store {summary, domains[], tags[], transcript, language, sentiment}
```

- **Providers are configuration, not code.** Endpoints, models, credentials and
  reasoning controls live in the database and are edited from the **AI settings →
  Providers and pipeline** page. No restart, no environment edit.
- **Two dialects** are supported: `openai-compatible` (LiteLLM, Ollama, vLLM, OpenAI,
  Groq, Together, OpenRouter) and `minimax` (MiniMax's own API).
- **The plan sets the pace.** The worker reads the provider's remaining quota and
  paces itself against it, so a shared subscription is never burned faster than it
  refills. Queue depth, plan time left and pause reasons are all visible in the app
  and in the telemetry.
- **A reconciler runs beside the worker** and asks the library the question the hook
  cannot: *which videos have never been analysed?* Whatever it finds is queued, so the
  queue keeps up with the library even when the hook missed something.

See [`plugins/ai-analysis/README.md`](plugins/ai-analysis/README.md) for the full
reference.

### Instagram sync (`plugins/instagram-sync`)

Scheduled Instagram → library sync, replacing the hand-run `gallery-dl` script.

1. Runs a vendored **gallery-dl** against an Instagram saved-posts feed.
2. Downloads land **directly in the gallery** — no staging directory, no move step.
3. The files that came down are handed to Hypergram's scanner so they appear in the
   library immediately.
4. A **poll** refreshes the library and the saved collections on an interval you
   configure from the Web UI.
5. **gallery-dl can update itself** from the Web UI: the plugin queries PyPI, verifies
   the download against the digest PyPI published, extracts it, smoke-tests it, and
   only then flips the active symlink.

The poll schedule is anchored on the **last poll**, not on boot time, so a server that
restarts often still polls. A poll never overlaps another one, and a tick is skipped
while the scanner is busy so a poll does not queue behind a large library scan.

See [`plugins/instagram-sync/README.md`](plugins/instagram-sync/README.md) for the full
reference.

## Efficiency

Hypergram inherits Foldergram's performance work and adds a Postgres-first database
on top of it. The details, the method and the scripts are in
[`docs/efficiency.md`](docs/efficiency.md); the short version is here.

### What changed, and what it measured

Measured on the production host: a 14 GB machine, a 511 MB database, about a hundred
thousand media items.

| Change | Before | After | |
| --- | ---: | ---: | ---: |
| The database in memory (`shared_buffers` 160 MB → 4 GB) — one row `UPDATE` | 710 ms warm, 6 s cold | **4 ms** | 177× |
| The same — the analysis itself | 14 s | **7 s** | 2× |
| A pool of workers instead of a batch barrier — throughput | 4.4 – 7 analyses/min | **16 – 32** | ~4× |
| The same — median analysis | 14.5 s | **7 – 11 s** | ~1.7× |

And the structural work, which does not show up as a single number:

- **Counts are stored, not counted.** Folder counts and global statistics are
  pre-computed columns and settings; no `COUNT(*)` runs on a hot path.
- **A write returns its row.** `RETURNING` replaced write-then-read. Two thirds of
  the process time had been spent parsing the database's answer, not in the database.
- **The queue reads the index, not the table.** One indexed claim per request, with
  the answers cached. On PostgreSQL the claim is a single statement using
  `FOR UPDATE SKIP LOCKED`, which is what lets a pool of workers take different rows
  without blocking each other.
- **The status page stopped reading the gallery root.** It used to do a synchronous
  directory read on a NAS on every poll, blocking the event loop while it waited.
- **Derivatives are sharded by asset key**, so moving a folder does not invalidate
  its thumbnails and previews.

### The engine-to-engine benchmark

`scripts/bench-compare.mjs` measures the database-backed endpoints of a running
server against a real library — a gallery of videos spread over 5 creator folders —
for both applications and both engines:

```bash
node scripts/bench-compare.mjs \
  --hypergram /path/to/hypergram \
  --foldergram /path/to/upstream-foldergram \
  --gallery "$PWD/gallery"
```

There are only three configurations, because upstream Foldergram at `890f521` is
**SQLite-only**: no `pg` dependency, `DB_DRIVER` is never read, one migrations
directory rather than a dialect pair. Asking it for PostgreSQL hands back SQLite
under a PostgreSQL label. The harness asserts which engine answered before it
reports a number, so a mislabelled arm cannot slip in.

**100 videos across 5 creator folders** — the mean of two full passes, one with each
application measured first, so neither benefits from a warm cache by being measured
second. Forty timed requests per endpoint per pass.

| Endpoint | Hypergram · PostgreSQL | Hypergram · SQLite | Foldergram · SQLite |
| --- | ---: | ---: | ---: |
| `GET /api/feed` (recent) | 7.88 ms | **3.19 ms** | 5.48 ms |
| `GET /api/folders/:slug/images` | 9.38 ms | **3.61 ms** | 6.29 ms |
| `GET /api/feed/moments` | 31.14 ms | **9.34 ms** | 12.74 ms |
| `GET /api/feed/search` | 7.83 ms | **4.37 ms** | 7.82 ms |
| `GET /api/collections` | 6.47 ms | **2.20 ms** | 2.90 ms |

**5000 videos across 5 creator folders** — the same matrix, fifty times the library.

| Endpoint | Hypergram · PostgreSQL | Hypergram · SQLite | Foldergram · SQLite |
| --- | ---: | ---: | ---: |
| `GET /api/feed` (recent) | 12.26 ms | **8.98 ms** | 26.38 ms |
| `GET /api/folders/:slug/images` | 14.63 ms | **5.14 ms** | 12.03 ms |
| `GET /api/feed/moments` | **51.81 ms** | 100.77 ms | 117.04 ms |
| `GET /api/feed/search` | 45.99 ms | **32.77 ms** | 66.54 ms |
| `GET /api/reels` (recommended) | **253.85 ms** | 388.37 ms | 48.76 ms |
| `GET /api/collections` | 56.55 ms | **5.63 ms** | 13.36 ms |

Three things to read out of them:

- **At 100 videos SQLite leads on every endpoint.** PostgreSQL answers every query
  over a socket, and at that scale the round trip *is* the cost. With 100 rows
  there is no write contention, so SQLite's single-writer limit — its real
  constraint — never binds.
- **At 5000 videos PostgreSQL leads on exactly two endpoints** — `/api/reels` (1.5×)
  and `/api/feed/moments` (1.9×) — the two whose cost grows with the library.
  It still loses on `/api/feed/search` and on `/api/collections`, where its
  disadvantage *widens* with the library rather than narrowing.
- **Hypergram on SQLite beats upstream Foldergram on all fourteen endpoints at 100
  videos** — the feed 1.7× faster, search 1.8× faster, the status page 1.7×
  faster. That is the fork's accumulated work, and it does not depend on the
  database.

And one finding that is about the fork rather than the engine, which the numbers
make plain and which is the next thing to fix: **the recommended-reels query scales
far worse than upstream's.** On SQLite it goes from 4.45 ms at 100 videos to
388.37 ms at 5000 — 76× for 50× the data — while upstream's goes from 10.08 ms to
48.76 ms, 4.8×. Upstream's query is nearly independent of the library size; the
fork's grows faster than linearly, and PostgreSQL closes only about a third of the
gap. The folder-diversity re-ranking and the hashed random ordering are the two
things upstream `890f521` does not have, and one of them is very likely the cause.

That is why PostgreSQL is the default here, and not the round trip:

1. **Scale.** The two queries that cross over are the ones that grow with the
   library, and the gap opens with the size of the library, not with the request
   rate.
2. **Concurrency.** The scanner, the web requests and the AI worker pool all write to
   the same database. SQLite has exactly one writer and the whole process serialises
   on it; PostgreSQL has one per connection.
3. **Operations.** `pg_dump`, streaming replication and point-in-time recovery are
   tools you have when the database is a server.

And one thing that is not about speed at all: **upstream Foldergram at `890f521`
cannot run on PostgreSQL.** The dialect abstraction, the `RETURNING` write, the
`SKIP LOCKED` queue claim, the trigram indexes and the paired migration sets are
all Hypergram-era work. "Postgres-first" is not a default that was flipped; it is a
capability the upstream commit does not have.

SQLite stays the default for the test suite and for throwaway installs — a test suite
that needs a database server is a test suite that does not get run.

## Tech Stack

**Backend**

- Node.js 22 + Express 5 + TypeScript
- **PostgreSQL via `pg`** (default) or SQLite via `node:sqlite` for development and
  tests
- Sharp for image derivatives
- FFmpeg and FFprobe for video thumbnails and on-demand transcoding
- Chokidar for the development watcher
- Zod for runtime validation
- OpenTelemetry for metrics and traces, Pyroscope for profiles

**Frontend**

- Vue 3
- Vite
- Vue I18n
- Vue Router 4
- Pinia
- UnoCSS

**Workspace**

- `pnpm` monorepo

## Localization

Client translations live under `client/src/locales/`.

- `en.json` is the canonical source locale and the first place new UI copy should be
  added.
- `es.json` and `zh.json` are the shipped Spanish and Chinese translations for the
  client.
- `client/src/locales/index.ts` wires locale resolution and the Vue I18n runtime.
- `pnpm --filter @hypergram/client test` includes a locale validation test that checks
  locale keys against `en.json`.

## Scripts

- `pnpm dev`
- `pnpm dev:server`
- `pnpm dev:client`
- `pnpm dev:docs`
- `pnpm build`
- `pnpm migrate`
- `pnpm start`
- `pnpm test`
- `pnpm rescan`

## Contributing

Hypergram accepts contributions — see [CONTRIBUTING.md](CONTRIBUTING.md) for the full
contribution policy, local setup notes, branch naming guidance, and pull request
expectations.

## Credits and License

Hypergram is a fork of **[Foldergram](https://github.com/foldergram/foldergram)**, a
local-first photo and video gallery for folders created by **Sajjad Ali**. The
frontend, the scanning and indexing model, the access-control model and the derivative
pipeline originate there; Hypergram changes the database story and adds the AI
analysis and Instagram integrations described above.

All of it is licensed under the **GNU Affero General Public License, version 3** — see
[LICENSE](LICENSE). Because Hypergram is a derivative work, it is distributed under the
same license, and the upstream copyright notices are retained. See [NOTICE](NOTICE) for
the full statement.

Upstream Foldergram remains the reference implementation and the place to report
issues that are not specific to Hypergram:
<https://github.com/foldergram/foldergram>.
