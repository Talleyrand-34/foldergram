#!/usr/bin/env node
/**
 * bench-db.mjs — a reproducible SQLite vs PostgreSQL benchmark for the queries
 * Hypergram runs on its hot paths.
 *
 * It applies the repository's own migrations for each dialect, seeds a
 * synthetic library, and times the queries the feed, the folder pages, the
 * library and the AI analysis pipeline actually issue.
 *
 * Usage:
 *   node scripts/bench-db.mjs                       # SQLite only
 *   node scripts/bench-db.mjs --rows 100000         # bigger library
 *   DATABASE_URL=postgresql://user:pass@host:5432/hypergram \
 *     node scripts/bench-db.mjs                     # both engines
 *
 * Options:
 *   --rows N         media rows to seed          (default 100000)
 *   --folders N      folders to seed             (default 2000)
 *   --iterations N   timed runs per query        (default 30)
 *   --database-url   PostgreSQL URL (or use DATABASE_URL)
 *   --keep           keep the temporary databases
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// `pg` lives in the server workspace.
const serverRequire = createRequire(path.join(ROOT, 'server', 'package.json'));
const pg = serverRequire('pg');

// ---------------------------------------------------------------------------
// arguments
// ---------------------------------------------------------------------------
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  const env = process.env[name.replace(/-/g, '_').toUpperCase()];
  return env ?? fallback;
}

const ROWS = Number(arg('rows', 100000));
const FOLDERS = Number(arg('folders', 2000));
const ITERATIONS = Number(arg('iterations', 30));
const DATABASE_URL = arg('database-url', null);
const KEEP = process.argv.includes('--keep');

// ---------------------------------------------------------------------------
// migrations
// ---------------------------------------------------------------------------
/**
 * Split a migration file into statements. Handles `--` comments and
 * dollar-quoted bodies (`$tag$ ... $tag$`), which the extension migration
 * uses.
 */
function splitStatements(sql) {
  const statements = [];
  let current = '';
  let i = 0;
  let dollarTag = null;

  while (i < sql.length) {
    if (dollarTag) {
      const end = sql.indexOf(dollarTag, i);
      if (end === -1) {
        current += sql.slice(i);
        break;
      }
      current += sql.slice(i, end + dollarTag.length);
      i = end + dollarTag.length;
      dollarTag = null;
      continue;
    }

    if (sql.startsWith('--', i)) {
      const nl = sql.indexOf('\n', i);
      i = nl === -1 ? sql.length : nl + 1;
      current += '\n';
      continue;
    }

    const dollar = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
    if (dollar) {
      dollarTag = dollar[0];
      current += dollar[0];
      i += dollar[0].length;
      continue;
    }

    if (sql[i] === ';') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      i += 1;
      continue;
    }

    current += sql[i];
    i += 1;
  }

  if (current.trim()) statements.push(current.trim());
  return statements;
}

function loadMigrations(dialect) {
  const dir = path.join(ROOT, 'server', 'db', 'migrations', dialect);
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => {
      const raw = fs.readFileSync(path.join(dir, file), 'utf8');
      const up = raw.split('-- migrate:down')[0].replace(/^-- migrate:up\s*/m, '');
      return { file, statements: splitStatements(up) };
    });
}

// ---------------------------------------------------------------------------
// engines
// ---------------------------------------------------------------------------
class SqliteEngine {
  constructor(file) {
    this.name = 'sqlite';
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
  }

  async exec(sql) {
    this.db.exec(sql);
  }

  async insertMany(table, columns, rows) {
    const placeholders = `(${columns.map(() => '?').join(',')})`;
    const stmt = this.db.prepare(
      `INSERT INTO ${table} (${columns.join(',')}) VALUES ${placeholders}`
    );
    this.db.exec('BEGIN');
    try {
      for (const row of rows) stmt.run(...row);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async query(sql, params = []) {
    const stmt = this.db.prepare(sql);
    return stmt.all(...params);
  }

  async queryOne(sql, params = []) {
    const stmt = this.db.prepare(sql);
    return stmt.get(...params) ?? null;
  }

  async execute(sql, params = []) {
    const stmt = this.db.prepare(sql);
    return { rowCount: stmt.run(...params).changes };
  }

  sizeBytes() {
    try {
      return fs.statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  close() {
    this.db.close();
  }
}

class PostgresEngine {
  constructor(url) {
    this.name = 'postgres';
    this.url = url;
    this.pool = new pg.Pool({ connectionString: url, max: 4 });
  }

  async exec(sql) {
    await this.pool.query(sql);
  }

  async insertMany(table, columns, rows) {
    const values = [];
    const params = [];
    let n = 1;
    for (const row of rows) {
      values.push(`(${row.map(() => `$${n++}`).join(',')})`);
      params.push(...row);
    }
    await this.pool.query(
      `INSERT INTO ${table} (${columns.join(',')}) VALUES ${values.join(',')}`,
      params
    );
  }

  async query(sql, params = []) {
    const { rows } = await this.pool.query(sql, params);
    return rows;
  }

  async queryOne(sql, params = []) {
    const { rows } = await this.pool.query(sql, params);
    return rows[0] ?? null;
  }

  async execute(sql, params = []) {
    const res = await this.pool.query(sql, params);
    return { rowCount: res.rowCount };
  }

  async sizeBytes() {
    const res = await this.pool.query(
      "SELECT pg_database_size(current_database()) AS size"
    );
    return Number(res.rows[0].size);
  }

  close() {
    return this.pool.end();
  }
}

// ---------------------------------------------------------------------------
// seeding
// ---------------------------------------------------------------------------
const FOLDER_COLUMNS = ['slug', 'name', 'folder_path', 'role', 'created_at', 'updated_at'];
const IMAGE_COLUMNS = [
  'folder_id', 'asset_key', 'filename', 'extension', 'relative_path', 'absolute_path',
  'file_size', 'width', 'height', 'media_type', 'mime_type', 'duration_ms',
  'checksum_or_fingerprint', 'mtime_ms', 'first_seen_at', 'sort_timestamp', 'taken_at',
  'taken_at_source', 'thumbnail_path', 'preview_path', 'playback_strategy',
  'is_deleted', 'is_trashed', 'created_at', 'updated_at',
  'ai_status', 'ai_summary', 'ai_tags', 'ai_transcript', 'ai_language'
];

const WORDS = [
  'beach', 'sunset', 'family', 'mountain', 'city', 'garden', 'old', 'blue',
  'winter', 'kitchen', 'hiking', 'birthday', 'street', 'cat', 'summer'
];

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const rand = seededRandom(20261128);

function isoStamp(dayOffset, hour = 0) {
  const base = Date.UTC(2024, 0, 1, hour, 0, 0);
  return new Date(base + dayOffset * 86400000).toISOString();
}

async function seed(engine) {
  const folders = [];
  for (let i = 1; i <= FOLDERS; i += 1) {
    const name = `${WORDS[i % WORDS.length]}-${i}`;
    folders.push([
      name,
      name,
      `/gallery/${name}`,
      'normal',
      isoStamp(0),
      isoStamp(0)
    ]);
  }
  await engine.insertMany('folders', FOLDER_COLUMNS, folders);

  // A skewed distribution: some folders hold a lot, most hold a few.
  const weights = new Array(FOLDERS).fill(1);
  for (let i = 0; i < FOLDERS; i += 1) weights[i] = 1 + Math.floor(rand() * 40);
  const total = weights.reduce((a, b) => a + b, 0);

  const rows = [];
  let id = 0;
  const batch = [];
  for (let i = 0; i < FOLDERS; i += 1) {
    const count = Math.max(1, Math.round((weights[i] / total) * ROWS));
    for (let j = 0; j < count && id < ROWS; j += 1) {
      id += 1;
      const folderId = i + 1;
      const isVideo = rand() < 0.08;
      const ext = isVideo ? 'mp4' : 'jpg';
      const name = `IMG_${String(id).padStart(6, '0')}.${ext}`;
      const day = Math.floor(rand() * 900);
      const taken = isoStamp(day, Math.floor(rand() * 24));
      const statusRoll = rand();
      const aiStatus =
        statusRoll < 0.2 ? 'pending' : statusRoll < 0.35 ? 'running' : statusRoll < 0.85 ? 'done' : null;
      const analysed = aiStatus === 'done';
      batch.push([
        folderId,
        `k${String(id).padStart(12, '0')}`,
        name,
        ext,
        `/gallery/folder-${folderId}/${name}`,
        `/data/gallery/folder-${folderId}/${name}`,
        isVideo ? 8_000_000 + Math.floor(rand() * 90_000_000) : 1_200_000 + Math.floor(rand() * 4_000_000),
        isVideo ? 1920 : 1200 + Math.floor(rand() * 3000),
        isVideo ? 1080 : 800 + Math.floor(rand() * 2000),
        isVideo ? 'video' : 'image',
        isVideo ? 'video/mp4' : 'image/jpeg',
        isVideo ? 4_000 + Math.floor(rand() * 120_000) : null,
        `sha256:${id.toString(16).padStart(64, '0')}`,
        1_700_000_000_000 + day * 86_400_000,
        taken,
        day * 86_400_000,
        day * 86_400_000 + Math.floor(rand() * 86_400_000),
        'exif',
        `thumbnails/${String(id % 64).padStart(2, '0')}/${id}.webp`,
        `previews/${String(id % 64).padStart(2, '0')}/${id}.webp`,
        isVideo ? 'preview' : 'preview',
        0,
        0,
        taken,
        taken,
        aiStatus,
        analysed ? `A ${WORDS[id % WORDS.length]} scene with people and light.` : null,
        analysed ? JSON.stringify([WORDS[id % WORDS.length], 'outdoors']) : null,
        analysed ? `A transcript of a ${WORDS[id % WORDS.length]} clip with some spoken words.` : null,
        analysed ? 'en' : null
      ]);
      if (batch.length >= 1000) {
        await engine.insertMany('images', IMAGE_COLUMNS, batch.splice(0));
      }
    }
  }
  if (batch.length) await engine.insertMany('images', IMAGE_COLUMNS, batch);
}

// ---------------------------------------------------------------------------
// the queries
// ---------------------------------------------------------------------------
/**
 * Every query is written twice, once per dialect, because the app itself
 * branches on the dialect (boolean literals, `SKIP LOCKED`, `DISTINCT ON`).
 */
const QUERIES = [
  {
    name: 'Feed page (recent, first page)',
    sqlite: `SELECT id, folder_id, filename, media_type, thumbnail_path, preview_path, sort_timestamp
              FROM images WHERE is_deleted = 0 AND is_trashed = 0
              ORDER BY sort_timestamp DESC, id DESC LIMIT 30`,
    postgres: `SELECT id, folder_id, filename, media_type, thumbnail_path, preview_path, sort_timestamp
                FROM images WHERE is_deleted = false AND is_trashed = false
                ORDER BY sort_timestamp DESC, id DESC LIMIT 30`
  },
  {
    name: 'Feed page (recent, deep offset)',
    sqlite: `SELECT id, folder_id, filename, media_type, thumbnail_path, preview_path, sort_timestamp
              FROM images WHERE is_deleted = 0 AND is_trashed = 0
              ORDER BY sort_timestamp DESC, id DESC LIMIT 30 OFFSET 50000`,
    postgres: `SELECT id, folder_id, filename, media_type, thumbnail_path, preview_path, sort_timestamp
                FROM images WHERE is_deleted = false AND is_trashed = false
                ORDER BY sort_timestamp DESC, id DESC LIMIT 30 OFFSET 50000`
  },
  {
    name: 'Folder page (one folder, 30 items)',
    sqlite: `SELECT id, filename, media_type, thumbnail_path, sort_timestamp
              FROM images WHERE folder_id = 7 AND is_deleted = 0 AND is_trashed = 0
              ORDER BY sort_timestamp DESC, id DESC LIMIT 30`,
    postgres: `SELECT id, filename, media_type, thumbnail_path, sort_timestamp
                FROM images WHERE folder_id = 7 AND is_deleted = false AND is_trashed = false
                ORDER BY sort_timestamp DESC, id DESC LIMIT 30`
  },
  {
    name: 'Folder counts (3 correlated subqueries)',
    sqlite: `SELECT
                (SELECT COUNT(*) FROM images WHERE folder_id = 7 AND is_deleted = 0 AND is_trashed = 0),
                (SELECT COUNT(*) FROM images WHERE folder_id = 7 AND media_type = 'video' AND is_deleted = 0 AND is_trashed = 0),
                (SELECT MAX(mtime_ms) FROM images WHERE folder_id = 7 AND is_deleted = 0 AND is_trashed = 0)`,
    postgres: `SELECT
                (SELECT COUNT(*) FROM images WHERE folder_id = 7 AND is_deleted = false AND is_trashed = false),
                (SELECT COUNT(*) FROM images WHERE folder_id = 7 AND media_type = 'video' AND is_deleted = false AND is_trashed = false),
                (SELECT MAX(mtime_ms) FROM images WHERE folder_id = 7 AND is_deleted = false AND is_trashed = false)`
  },
  {
    name: 'Folder list with cover avatar',
    sqlite: `SELECT f.id, f.name,
                (SELECT thumbnail_path FROM images i
                  WHERE i.folder_id = f.id AND i.is_deleted = 0 AND i.is_trashed = 0
                  ORDER BY i.sort_timestamp DESC, i.id DESC LIMIT 1) AS cover
              FROM folders f WHERE f.role = 'normal' ORDER BY f.name LIMIT 200`,
    postgres: `SELECT f.id, f.name,
                (SELECT thumbnail_path FROM images i
                  WHERE i.folder_id = f.id AND i.is_deleted = false AND i.is_trashed = false
                  ORDER BY i.sort_timestamp DESC, i.id DESC LIMIT 1) AS cover
              FROM folders f WHERE f.role = 'normal' ORDER BY f.name LIMIT 200`
  },
  {
    name: 'Library search (filename LIKE)',
    sqlite: `SELECT id, filename FROM images
              WHERE is_deleted = 0 AND is_trashed = 0 AND filename LIKE '%IMG_0012%'
              ORDER BY sort_timestamp DESC LIMIT 50`,
    postgres: `SELECT id, filename FROM images
                WHERE is_deleted = false AND is_trashed = false AND filename LIKE '%IMG_0012%'
                ORDER BY sort_timestamp DESC LIMIT 50`
  },
  {
    name: 'AI summary search (trigram index)',
    sqlite: `SELECT id, ai_summary FROM images
              WHERE ai_summary IS NOT NULL AND ai_summary LIKE '%beach%' LIMIT 50`,
    postgres: `SELECT id, ai_summary FROM images
                WHERE ai_summary IS NOT NULL AND ai_summary LIKE '%beach%' LIMIT 50`
  },
  {
    name: 'Global stats (count + sum over the whole table)',
    sqlite: `SELECT COUNT(*), SUM(file_size), MAX(mtime_ms) FROM images WHERE is_deleted = 0`,
    postgres: `SELECT COUNT(*), SUM(file_size), MAX(mtime_ms) FROM images WHERE is_deleted = false`
  },
  {
    name: 'AI queue: claim one pending video',
    sqlite: `SELECT id, folder_id, absolute_path, mtime_ms FROM images
              WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'pending'
              ORDER BY id ASC LIMIT 1`,
    postgres: `UPDATE images SET ai_status = 'running'
                WHERE id = (SELECT id FROM images
                             WHERE media_type = 'video' AND is_deleted = false AND ai_status = 'pending'
                             ORDER BY id ASC FOR UPDATE SKIP LOCKED LIMIT 1)
                RETURNING id, folder_id, absolute_path, mtime_ms`
  },
  {
    name: 'AI status: single row UPDATE',
    sqlite: `UPDATE images SET ai_status = 'done', ai_analyzed_at = ? WHERE id = 12345`,
    postgres: `UPDATE images SET ai_status = 'done', ai_analyzed_at = $1 WHERE id = 12345`,
    params: () => [new Date().toISOString()]
  },
  {
    name: 'Moments (capture-date coverage)',
    sqlite: `SELECT id, folder_id, filename, taken_at FROM images
              WHERE taken_at IS NOT NULL AND is_deleted = 0 AND is_trashed = 0
              ORDER BY taken_at DESC LIMIT 50`,
    postgres: `SELECT id, folder_id, filename, taken_at FROM images
                WHERE taken_at IS NOT NULL AND is_deleted = false AND is_trashed = false
                ORDER BY taken_at DESC LIMIT 50`
  }
];

// The postgres "claim" query mutates state; the claim is a write path and the
// two dialects are not comparable row for row, so it is timed separately.
const MUTATING = new Set(['AI queue: claim one pending video', 'AI status: single row UPDATE']);

// ---------------------------------------------------------------------------
// concurrency: the case PostgreSQL is actually there for
// ---------------------------------------------------------------------------
/**
 * The AI analysis pipeline runs a pool of workers that all claim rows from the
 * same queue. That is a write-contention workload, and it is where the two
 * engines differ: SQLite has exactly one writer, PostgreSQL has one per
 * connection.
 *
 * Each worker claims a row and marks it running, exactly as the plugin does.
 */
const CONCURRENCY_WORKERS = 8;
const CONCURRENCY_CLAIMS_PER_WORKER = 60;

async function benchConcurrency(engine) {
  // Put a known number of rows back in the queue.
  await engine.exec(
    engine.name === 'postgres'
      ? `UPDATE images SET ai_status = 'pending' WHERE media_type = 'video'`
      : `UPDATE images SET ai_status = 'pending' WHERE media_type = 'video'`
  );

  const claim = async () => {
    if (engine.name === 'postgres') {
      const row = await engine.queryOne(
        `UPDATE images SET ai_status = 'running'
          WHERE id = (SELECT id FROM images
                       WHERE media_type = 'video' AND is_deleted = false AND ai_status = 'pending'
                       ORDER BY id ASC FOR UPDATE SKIP LOCKED LIMIT 1)
          RETURNING id`
      );
      return row ? 1 : 0;
    }
    // SQLite: no SKIP LOCKED, so the guard on the UPDATE is what keeps two
    // workers from taking the same row — the same shape the plugin uses.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const row = await engine.queryOne(
        `SELECT id FROM images
          WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'pending'
          ORDER BY id ASC LIMIT 1`
      );
      if (!row) return 0;
      const res = await engine.execute(
        `UPDATE images SET ai_status = 'running' WHERE id = ? AND ai_status = 'pending'`,
        [row.id]
      );
      if (res.rowCount > 0) return 1;
    }
    return 0;
  };

  const t0 = process.hrtime.bigint();
  await Promise.all(
    Array.from({ length: CONCURRENCY_WORKERS }, async () => {
      for (let i = 0; i < CONCURRENCY_CLAIMS_PER_WORKER; i += 1) await claim();
    })
  );
  const elapsed = Number(process.hrtime.bigint() - t0) / 1e9;

  return {
    workers: CONCURRENCY_WORKERS,
    perWorker: CONCURRENCY_CLAIMS_PER_WORKER,
    elapsed,
    perSecond: (CONCURRENCY_WORKERS * CONCURRENCY_CLAIMS_PER_WORKER) / elapsed
  };
}

// ---------------------------------------------------------------------------
// running
// ---------------------------------------------------------------------------
function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return { median, p95, min: sorted[0], max: sorted[sorted.length - 1] };
}

async function timeQuery(engine, sql, params) {
  const samples = [];
  for (let i = 0; i < ITERATIONS + 3; i += 1) {
    const t0 = process.hrtime.bigint();
    await engine.query(sql, params);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (i >= 3) samples.push(ms);
  }
  return stats(samples);
}

async function prepare(engine) {
  if (engine.name === 'postgres') {
    // The app's migration runner creates the extensions before the migrations
    // run, because the trigram indexes are parsed with the operator class
    // already in place.
    await engine.exec('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public');
  }
  for (const migration of loadMigrations(engine.name)) {
    for (const statement of migration.statements) {
      try {
        await engine.exec(statement);
      } catch (err) {
        if (engine.name === 'postgres' && /already exists/i.test(String(err.message))) continue;
        throw new Error(`${engine.name}/${migration.file}: ${err.message}\n---\n${statement.slice(0, 300)}`);
      }
    }
  }
}

async function runEngine(engine, label) {
  console.error(`\n[${label}] applying migrations...`);
  await prepare(engine);
  console.error(`[${label}] seeding ${ROWS} rows across ${FOLDERS} folders...`);
  const t0 = Date.now();
  await seed(engine);
  console.error(`[${label}] seeded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await engine.exec('ANALYZE');
  if (engine.name === 'postgres') await engine.exec('VACUUM ANALYZE');

  const size = await engine.sizeBytes();
  const results = [];
  for (const q of QUERIES) {
    const sql = q[engine.name];
    const params = q.params ? q.params() : [];
    const r = await timeQuery(engine, sql, params);
    results.push({ name: q.name, ...r });
    console.error(
      `[${label}] ${q.name.padEnd(46)} median ${r.median.toFixed(2)} ms  p95 ${r.p95.toFixed(2)} ms`
    );
  }

  const concurrency = await benchConcurrency(engine);
  console.error(
    `[${label}] concurrent claims                 ${concurrency.perSecond.toFixed(0)} claims/s ` +
      `(${concurrency.workers} workers, ${concurrency.elapsed.toFixed(2)} s)`
  );
  return { label, size, results, concurrency };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hypergram-bench-'));
const sqliteFile = path.join(tmp, 'bench.sqlite');
const engines = [];

console.error(`Hypergram database benchmark`);
console.error(`  rows: ${ROWS}, folders: ${FOLDERS}, iterations: ${ITERATIONS}`);

const sqlite = new SqliteEngine(sqliteFile);
engines.push(sqlite);

if (DATABASE_URL) {
  const postgres = new PostgresEngine(DATABASE_URL);
  await postgres.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  engines.push(postgres);
} else {
  console.error('  no DATABASE_URL: SQLite only. Set one to compare both engines.');
}

const reports = [];
for (const engine of engines) {
  reports.push(await runEngine(engine, engine.name));
}

for (const engine of engines) {
  await engine.close();
}

if (!KEEP) fs.rmSync(tmp, { recursive: true, force: true });

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------
const fmt = (n) => n.toFixed(2);
console.log('\n### Hypergram database benchmark\n');
console.log(
  `Library: ${ROWS.toLocaleString('en-US')} media items in ${FOLDERS.toLocaleString('en-US')} folders. ` +
  `${ITERATIONS} timed runs per query, median and p95 in milliseconds.\n`
);

if (reports.length === 2) {
  const [sqliteReport, postgresReport] = reports;
  console.log('| Query | SQLite median | PostgreSQL median | PostgreSQL p95 | Winner |');
  console.log('| --- | ---: | ---: | ---: | :---: |');
  for (let i = 0; i < QUERIES.length; i += 1) {
    const s = sqliteReport.results[i];
    const p = postgresReport.results[i];
    const winner = p.median < s.median ? 'PostgreSQL' : 'SQLite';
    console.log(
      `| ${QUERIES[i].name} | ${fmt(s.median)} ms | ${fmt(p.median)} ms | ${fmt(p.p95)} ms | ${winner} |`
    );
  }
  console.log(
    `\nDatabase size: SQLite ${(sqliteReport.size / 1024 / 1024).toFixed(1)} MB, ` +
      `PostgreSQL ${(postgresReport.size / 1024 / 1024).toFixed(1)} MB.`
  );
  console.log('\n### Concurrent queue claims (the AI analysis workload)\n');
  console.log(
    `${sqliteReport.concurrency.workers} workers, ` +
      `${sqliteReport.concurrency.perWorker} claims each, on the same queue.\n`
  );
  console.log('| Engine | Wall time | Throughput |');
  console.log('| --- | ---: | ---: |');
  console.log(
    `| SQLite | ${sqliteReport.concurrency.elapsed.toFixed(2)} s | ` +
      `${sqliteReport.concurrency.perSecond.toFixed(0)} claims/s |`
  );
  console.log(
    `| PostgreSQL | ${postgresReport.concurrency.elapsed.toFixed(2)} s | ` +
      `${postgresReport.concurrency.perSecond.toFixed(0)} claims/s |`
  );
  console.log(
    `\nPostgreSQL is ${(postgresReport.concurrency.perSecond / sqliteReport.concurrency.perSecond).toFixed(1)}x ` +
      `the throughput of SQLite on this workload.`
  );
} else {
  const report = reports[0];
  console.log('| Query | Median | p95 |');
  console.log('| --- | ---: | ---: |');
  for (const r of report.results) {
    console.log(`| ${r.name} | ${fmt(r.median)} ms | ${fmt(r.p95)} ms |`);
  }
  console.log(`\nDatabase size: ${(report.size / 1024 / 1024).toFixed(1)} MB.`);
  console.log(
    `\nConcurrent queue claims: ${report.concurrency.perSecond.toFixed(0)} claims/s ` +
      `with ${report.concurrency.workers} workers.`
  );
}
console.log();
