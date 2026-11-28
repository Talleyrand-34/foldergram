# Efficiency

Hypergram is a fork of [Foldergram](https://github.com/foldergram/foldergram), and it
inherits its performance work. This page collects what the database layer does
differently, what it measured, and how to reproduce the measurement yourself.

There are two kinds of numbers here, and they are not the same thing:

- **Before and after** — measurements taken on the production host while a change
  was made. They say what a change was worth.
- **Engine to engine** — a benchmark you can run on your own machine. It says what
  a database engine does on *your* library.

---

## What the database layer does differently

### Counts are stored, not counted

`folders` carries `image_count`, `video_count` and `latest_image_mtime_ms`, updated
by `folderRepository.updateCounts()` after a scan or a mutation. The global totals
(`stat.media_count`, `stat.video_count`, `stat.folder_count`) live in `app_settings`
and are refreshed by `statsRepository.refresh()`.

Nothing on a hot path runs a `COUNT(*)` over the media table. The status page and the
library header read pre-computed numbers.

### A write returns its row

Writing an image and reading it again were two round trips, and the row that came
back is a kilobyte wide — the summary, the tags, the domains and the transcript of
the analysis. The flame graph of the process showed where that ended up: **two
thirds of the time of the process was spent parsing the answer of the database, not
in the database itself**.

The write now brings the row back with `RETURNING`, so the scan reads the row once
instead of twice.

### The queue reads the index, not the table

The AI queue used to read the whole table to find the next pending video. It now
claims one row with an indexed lookup, and the answers are cached, so a burst of
requests for the same queue state does not hit the database at all.

On PostgreSQL the claim is a single statement:

```sql
UPDATE images SET ai_status = 'running'
 WHERE id = (SELECT id FROM images
              WHERE media_type = 'video' AND is_deleted = false AND ai_status = 'pending'
              ORDER BY id ASC FOR UPDATE SKIP LOCKED LIMIT 1)
RETURNING id, folder_id, absolute_path, mtime_ms
```

`FOR UPDATE SKIP LOCKED` is what lets a pool of workers take different rows without
blocking each other. SQLite has no equivalent, so there the row is selected and
then claimed with a guarded `UPDATE` — correct, but two statements.

### The status page stopped reading the gallery root

The status page asked for the number of media files in the gallery root on every
request, and that number came from a **synchronous read of a directory that lives on
a NAS**. Every poll paid for a network round trip, and the read blocked the whole
event loop while it waited.

The count is now read asynchronously and kept for a while — the files that sit
directly in the gallery root change when the gallery is rearranged, not every second.

### Derivatives are sharded by asset key

Generated derivatives are stored under stable asset-key shards instead of mirroring
the source folders. Moving a folder does not invalidate its thumbnails and previews,
and a full scan can repair surviving legacy derivatives in place instead of
regenerating them.

### PostgreSQL is the default

The shipped Compose file starts PostgreSQL 16 with a healthcheck and waits for it.
The migrations exist for both dialects, but the production path is PostgreSQL:
it has the `SKIP LOCKED` queue claim, the `RETURNING` write, the trigram indexes
behind AI summary search, and it is the engine that survives more than one process
and more than one writer.

---

## What the changes measured

Measured on the production host: a 14 GB machine, a 511 MB database, a library of
about a hundred thousand media items.

### The database in memory

The default `shared_buffers` is 160 MB. On a 511 MB database that means every
random read is a disk read, and the disk there has a random latency of about 145 ms.

| | before | after | |
| --- | ---: | ---: | --- |
| `UPDATE` of one row (the AI status) | 710 ms warm, 6 s cold | **4 ms** | 177× |
| The analysis itself | 14 s | **7 s** | 2× |

The fix is configuration, not code:

```ini
# /etc/postgresql/17/main/postgresql.conf
shared_buffers = 4GB
effective_cache_size = 8GB
```

### A pool of workers instead of a batch barrier

The worker started three analyses, waited for all three, and only then started the
next three. The slowest of the batch held the other two hostage. A worker that
finishes takes the next video immediately.

| | before | after | |
| --- | ---: | ---: | --- |
| Analyses per minute | 4.4 – 7 | **16 – 32** | ~4× |
| Median analysis | 14.5 s | **7 – 11 s** | ~1.7× |

### The part that is still open

The `images` table carries **34 indexes**. A change to `ai_status` is not a HOT
update, so every `UPDATE` rewrites the row's 34 index entries: 41 buffers and
330 KB of random writes, for a row that changes two columns.

Moving the AI status out of `images` into its own small table would make those
updates HOT, and the database cost of an analysis would fall by roughly a factor of
eight. That is the largest piece of efficiency work left.

---

## The engine-to-engine benchmark

The scripts in `scripts/` measure the database-backed HTTP endpoints of a running
server against a real library. They touch nothing from the AI analysis plugin: this
is the database, not the model pipeline.

```bash
# 100 videos across 5 creator folders
for i in 1 2 3 4 5; do
  mkdir -p "gallery/creator-$i"
  for j in $(seq 1 20); do
    ffmpeg -v error -y -f lavfi -i "testsrc=size=320x240:rate=10:duration=1" \
      -f lavfi -i "sine=frequency=300:duration=1" \
      -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
      "gallery/creator-$i/clip_$(printf '%03d' $j).mp4"
  done
done

# measure Hypergram against upstream Foldergram, on both engines
node scripts/bench-compare.mjs \
  --hypergram /path/to/hypergram \
  --foldergram /path/to/upstream-foldergram \
  --gallery "$PWD/gallery" \
  --pg-host 127.0.0.1 --pg-port 5432 --pg-user hypergram
```

Each PostgreSQL run gets a fresh database, so every measurement starts from the same
empty schema. `bench-app-db.mjs` measures a single application on a single engine;
`bench-db.mjs` goes lower and times the raw statements with the repository's own
migrations.

### What the measurement shows

At this size — 100 videos, 5 folders, one node — **SQLite is faster on almost every
endpoint**, and the difference holds across both applications and across both runs:

- PostgreSQL answers every query over a socket. That round trip costs about one
  millisecond, and at this scale it is the whole cost.
- SQLite answers in process. There is nothing to wait for.
- With 100 rows there is no write contention, so SQLite's single-writer limit — its
  real constraint — never binds.

The table below is the **mean of two full passes**, one with Hypergram measured
first and one with Foldergram measured first, so neither application benefits from a
warm cache by being measured second. Forty timed requests per endpoint per pass.

| Endpoint | Hypergram · SQLite | Hypergram · PostgreSQL | Foldergram · SQLite | Foldergram · PostgreSQL |
| --- | ---: | ---: | ---: | ---: |
| `GET /api/health` | 1.70 ms | 1.13 ms | 1.93 ms | 1.32 ms |
| `GET /api/status` | 2.39 ms | 3.27 ms | 2.77 ms | 3.72 ms |
| `GET /api/feed` (recent) | 3.19 ms | 4.13 ms | 3.00 ms | 4.53 ms |
| `GET /api/feed` (random) | 2.65 ms | 4.62 ms | 2.96 ms | 4.60 ms |
| `GET /api/reels` (recommended) | 4.29 ms | 6.04 ms | 4.17 ms | 7.36 ms |
| `GET /api/folders` | 2.79 ms | 4.58 ms | 2.47 ms | 6.86 ms |
| `GET /api/folders/:slug` | 1.98 ms | 4.42 ms | 2.04 ms | 5.02 ms |
| `GET /api/folders/:slug/images` | 3.00 ms | 8.56 ms | 3.99 ms | 10.20 ms |
| `GET /api/folders/:slug/stories` | 2.10 ms | 5.43 ms | 2.57 ms | 7.17 ms |
| `GET /api/feed/moments` | 9.88 ms | 16.38 ms | 8.41 ms | 18.38 ms |
| `GET /api/feed/search` | 5.27 ms | 8.18 ms | 4.13 ms | 10.46 ms |
| `GET /api/places` | 1.76 ms | 2.58 ms | 1.38 ms | 3.08 ms |
| `GET /api/likes/ids` | 1.58 ms | 1.56 ms | 1.38 ms | 1.89 ms |
| `GET /api/collections` | 2.38 ms | 5.89 ms | 2.14 ms | 7.21 ms |

Read that table carefully, because two of its columns are not what a benchmark is
usually for:

- **Hypergram and Foldergram are the same.** Every difference between those two
  columns is inside the noise: the run-to-run spread between the two passes is a
  **median of 17 % and a worst case of 51 %** on a shared machine. The rebrand
  changed the name, the database default and the packaging; it did not change how
  the database behaves, and the measurement confirms it did not have to.
- **SQLite is the faster read engine at this size**, and the gap is consistent, not
  noise. PostgreSQL pays a round trip per query; SQLite pays nothing.

This is the honest result, and it is worth saying plainly: **for a small library on
one machine, the embedded database is the faster choice.**

### Where PostgreSQL pulls ahead

The round trip is a fixed cost; the work is not. As the library grows, the queries
that have to sort or count start to dominate, and that is where the engines part
company. Measured with the repository's own migrations and a hundred thousand
media items:

| Query | SQLite | PostgreSQL | |
| --- | ---: | ---: | ---: |
| Feed page, first page (30 of 100 000, ordered) | 42.13 ms | **1.09 ms** | 39× |
| Feed page, deep offset (30 at offset 50 000) | 518.90 ms | **53.01 ms** | 9.8× |
| Folder page (30 of one folder) | 0.11 ms | 0.96 ms | — |
| Folder counts (3 correlated subqueries) | 0.11 ms | 1.91 ms | — |
| Global statistics (count + sum over the table) | 37.94 ms | 41.99 ms | — |

The feed query is the one the app runs on every page of the feed, and it is the one
that scales with the library. Everything else is a per-folder or per-request cost
that neither engine is struggling with.

The same measurement at 100 videos says the opposite of the table above: on a
library this small, SQLite is the faster engine on every read, because the round
trip *is* the cost and there is nothing to amortise it over. The two tables are not
in conflict — they say that the engine you want depends on the size of the library
and on how many writers there are, and that is exactly the trade-off worth making
explicit rather than guessing at.

### So why is PostgreSQL the default?

Three reasons, in order of how often they bite:

1. **Scale.** The feed query above. The gap opens with the library, not with the
   request rate.
2. **Concurrency.** The scanner, the web requests and the AI worker pool all write
   to the same database. SQLite has exactly one writer, and the whole process
   serialises on it. PostgreSQL has one writer per connection, and `SKIP LOCKED`
   makes the queue claim safe without a lock table.
3. **Operations.** `pg_dump`, streaming replication, point-in-time recovery and
   `pg_stat_statements` are tools you have when the database is a server, and they
   are the tools you need at three in the morning.

SQLite is not going away: it stays the default for the test suite and for throwaway
installs, because a test suite that needs a database server is a test suite that
does not get run.

---

## Reproducing it

| Script | What it does |
| --- | --- |
| `scripts/bench-app-db.mjs` | Starts one application, scans a gallery, times the database-backed endpoints. |
| `scripts/bench-compare.mjs` | Runs the matrix — both applications, both engines — and prints the comparison table. |
| `scripts/bench-db.mjs` | Times the raw statements against both engines, using the repository's own migrations. |

All three take `--help`-style flags; run them without arguments to see them.
