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

# measure Hypergram against upstream Foldergram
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

### The matrix, and why it has three columns and not four

Upstream Foldergram at `890f521` is **SQLite-only**. It has no `pg` dependency, it
never reads `DB_DRIVER`, and it ships one `migrations/` directory rather than a
`postgres/` and a `sqlite/` pair. Asking it for PostgreSQL hands back SQLite under a
PostgreSQL label — and the two columns then look like an engine comparison while
being the same configuration measured twice.

So the matrix contains only configurations that really exist:

| Configuration | Engine |
| --- | --- |
| Hypergram · PostgreSQL | PostgreSQL |
| Hypergram · SQLite | SQLite |
| Foldergram · SQLite | SQLite |

The harness asserts which engine answered before it reports a number
(`engine in use: postgres — postgres rows: 5000`), so a mislabelled arm cannot slip
into the table again.

### 100 videos across 5 creator folders

The mean of two full passes, one with each application measured first, so neither
benefits from a warm cache by being measured second. Forty timed requests per
endpoint per pass.

| Endpoint | Hypergram · PostgreSQL | Hypergram · SQLite | Foldergram · SQLite |
| --- | ---: | ---: | ---: |
| `GET /api/health` | 2.37 ms | **1.49 ms** | 2.86 ms |
| `GET /api/status` | 6.45 ms | **2.32 ms** | 3.88 ms |
| `GET /api/feed` (recent) | 7.88 ms | **3.19 ms** | 5.48 ms |
| `GET /api/feed` (random) | 7.51 ms | **3.25 ms** | 6.87 ms |
| `GET /api/reels` (recommended) | 12.22 ms | **4.45 ms** | 9.43 ms |
| `GET /api/folders` | 7.04 ms | **2.74 ms** | 4.88 ms |
| `GET /api/folders/:slug` | 6.15 ms | **2.02 ms** | 2.58 ms |
| `GET /api/folders/:slug/images` | 9.38 ms | **3.61 ms** | 6.29 ms |
| `GET /api/folders/:slug/stories` | 9.50 ms | **2.41 ms** | 3.27 ms |
| `GET /api/feed/moments` | 31.14 ms | **9.34 ms** | 12.74 ms |
| `GET /api/feed/search` | 7.83 ms | **4.37 ms** | 7.82 ms |
| `GET /api/places` | 2.82 ms | **1.63 ms** | 1.68 ms |
| `GET /api/likes` | 3.72 ms | **1.99 ms** | 2.78 ms |
| `GET /api/collections` | 6.47 ms | **2.20 ms** | 2.90 ms |

**At this size SQLite leads on every endpoint.** The reason is not subtle:
PostgreSQL answers every query over a socket, and that round trip costs about a
millisecond — at 100 rows it *is* the cost. SQLite answers in process, and with 100
rows there is no write contention, so SQLite's single-writer limit, its real
constraint, never binds.

Also worth reading off this table: **Hypergram on SQLite is faster than upstream
Foldergram on all fourteen endpoints** — the feed is 1.7× faster, the moments feed
1.4× faster, search 1.8× faster, the status page 1.7× faster. That is the fork's
accumulated work (the `RETURNING` write, the pre-computed counts, the cached queue
answers), and it is independent of the database.

### 5000 videos across 5 creator folders

The same matrix, the same method, fifty times the library.

| Endpoint | Hypergram · PostgreSQL | Hypergram · SQLite | Foldergram · SQLite |
| --- | ---: | ---: | ---: |
| `GET /api/health` | 1.38 ms | 1.37 ms | **1.00 ms** |
| `GET /api/status` | 3.41 ms | **2.65 ms** | 16.44 ms |
| `GET /api/feed` (recent) | 12.26 ms | **8.98 ms** | 26.38 ms |
| `GET /api/feed` (random) | 12.87 ms | **6.94 ms** | 26.27 ms |
| `GET /api/reels` (recommended) | **253.85 ms** | 388.37 ms | 48.76 ms |
| `GET /api/folders` | 13.43 ms | **13.16 ms** | 17.03 ms |
| `GET /api/folders/:slug` | 11.85 ms | **4.06 ms** | 6.23 ms |
| `GET /api/folders/:slug/images` | 14.63 ms | **5.14 ms** | 12.03 ms |
| `GET /api/folders/:slug/stories` | 12.82 ms | **7.20 ms** | 10.17 ms |
| `GET /api/feed/moments` | **51.81 ms** | 100.77 ms | 117.04 ms |
| `GET /api/feed/search` | 45.99 ms | **32.77 ms** | 66.54 ms |
| `GET /api/places` | 8.25 ms | 4.76 ms | **1.08 ms** |
| `GET /api/likes` | 11.01 ms | **5.56 ms** | 10.47 ms |
| `GET /api/collections` | 56.55 ms | **5.63 ms** | 13.36 ms |

### What the two tables say together

**PostgreSQL pulls ahead on exactly two endpoints, and only once the library is big
enough.** Comparing Hypergram on PostgreSQL against Hypergram on SQLite:

| Endpoint | 100 videos | 5000 videos | |
| --- | --- | --- | --- |
| `/api/reels` | SQLite 2.7× ahead | **PostgreSQL 1.5× ahead** | crossover |
| `/api/feed/moments` | SQLite 3.3× ahead | **PostgreSQL 1.9× ahead** | crossover |
| `/api/feed/search` | SQLite 1.8× ahead | SQLite 1.4× ahead | no crossover |
| `/api/collections` | SQLite 2.9× ahead | SQLite 10× ahead | no crossover |

The two that cross over are the two whose cost grows with the library: the
recommended-reels query and the capture-date feed. The two that do not cross over
stay dominated by the fixed per-query cost, and on `/api/collections` PostgreSQL's
disadvantage *widens* with the library — 2.9× at 100 videos, 10× at 5000. That is
not round-trip overhead; it looks like PostgreSQL is not using an index the way
SQLite does, and it deserves an `EXPLAIN`.

**There is also a real regression in the fork, and it is not about the engine.**
The recommended-reels query scales like this on SQLite:

| | 100 videos | 5000 videos | growth |
| --- | ---: | ---: | --- |
| Foldergram | 10.08 ms | 48.76 ms | **4.8×** for 50× the data |
| Hypergram | 4.45 ms | 388.37 ms | **76×** for 50× the data |

Upstream's reels query is nearly independent of the library size; the fork's grows
faster than linearly, and PostgreSQL only closes about a third of the gap
(253.85 ms against upstream's 48.76 ms). The two things upstream `890f521` does not
have are the folder-diversity re-ranking and the hashed random ordering, and one of
them is very likely the cause. This is a finding about the fork's own code, not a
measurement artefact, and it is the next thing to fix.

### So why is PostgreSQL the default?

Against upstream's only option — Foldergram on SQLite — Hypergram on PostgreSQL is
**2.2× faster on the feed, 2.9× faster on the moments feed, 4.8× faster on the
status page, 1.4× faster on search** at 5000 videos. It is **5.2× slower on
`/api/reels`**, which is the regression above, and slower on `/api/places` and
`/api/collections`, where the query plans want looking at.

The default is right for three reasons, in order of how often they bite:

1. **Scale.** The two queries that cross over are the ones that grow with the
   library, and the gap opens with the library, not with the request rate.
2. **Concurrency.** The scanner, the web requests and the AI worker pool all write
   to the same database. SQLite has exactly one writer, and the whole process
   serialises on it. PostgreSQL has one writer per connection, and `SKIP LOCKED`
   makes the queue claim safe without a lock table.
3. **Operations.** `pg_dump`, streaming replication, point-in-time recovery and
   `pg_stat_statements` are tools you have when the database is a server, and they
   are the tools you need at three in the morning.

And one more that is not about speed at all: **upstream `890f521` cannot run on
PostgreSQL.** The dialect abstraction, the `RETURNING` write, the `SKIP LOCKED` queue
claim, the trigram indexes and the paired migration sets are all Hypergram-era
work. "Postgres-first" is not a default that was flipped; it is a capability the
upstream commit does not have.

SQLite is not going away: it stays the default for the test suite and for throwaway
installs, because a test suite that needs a database server is a test suite that
does not get run.

---

## Reproducing it

| Script | What it does |
| --- | --- |
| `scripts/bench-app-db.mjs` | Starts one application, scans a gallery, times the database-backed endpoints. |
| `scripts/bench-compare.mjs` | Runs the matrix — the applications, on the engines they support — and prints the comparison table. |
| `scripts/bench-db.mjs` | Times the raw statements against both engines, using the repository's own migrations. |

All three take flags; run them without arguments to see them.
