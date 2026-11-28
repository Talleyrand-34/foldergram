#!/usr/bin/env node
/**
 * bench-app-db.mjs — measure the database-backed HTTP endpoints of a running
 * Hypergram (or upstream Foldergram) server.
 *
 * The app is started, the library is scanned, and the endpoints that read from
 * the database are timed. Nothing from the AI analysis plugin is touched: this
 * measures the database, not the model pipeline.
 *
 * Usage:
 *   node scripts/bench-app-db.mjs \
 *     --app /path/to/repo --label "Hypergram" --db postgres \
 *     --database-url postgresql://user@host:5432/db \
 *     --gallery /path/to/gallery --port 4181
 *
 * Options:
 *   --app DIR          the application checkout to measure      (required)
 *   --label NAME       the name used in the report              (required)
 *   --db NAME          sqlite | postgres                        (required)
 *   --database-url URL PostgreSQL connection string             (for postgres)
 *   --gallery DIR      the media root to scan                    (required)
 *   --port N           the port to serve on                      (default 4181)
 *   --iterations N     timed requests per endpoint               (default 40)
 *   --warmup N         untimed requests per endpoint             (default 5)
 *   --keep             keep the temporary data root
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const APP = arg('app');
const LABEL = arg('label');
const DB = arg('db');
const DATABASE_URL = arg('database-url', process.env.DATABASE_URL ?? '');
const GALLERY = arg('gallery');
const PORT = Number(arg('port', 4181));
const ITERATIONS = Number(arg('iterations', 40));
const WARMUP = Number(arg('warmup', 5));
const DERIVATIVES = arg('derivatives', 'eager');
// seconds
const SCAN_TIMEOUT = Number(arg('scan-timeout', 1800)) * 1000;
const KEEP = process.argv.includes('--keep');

if (!APP || !LABEL || !DB || !GALLERY) {
  console.error('usage: bench-app-db.mjs --app DIR --label NAME --db sqlite|postgres --gallery DIR [--database-url URL]');
  process.exit(2);
}

const BASE = `http://127.0.0.1:${PORT}`;

// ---------------------------------------------------------------------------
// the endpoints that read from the database
// ---------------------------------------------------------------------------
/**
 * `folders` is filled in once the library has been scanned, so the folder
 * endpoints hit rows that really exist.
 */
const ENDPOINTS = [
  { name: 'GET /api/health', path: '/api/health' },
  { name: 'GET /api/status', path: '/api/status' },
  { name: 'GET /api/feed (recent)', path: '/api/feed?page=1&limit=24&mode=recent' },
  { name: 'GET /api/feed (random)', path: '/api/feed?page=1&limit=24&mode=random' },
  { name: 'GET /api/reels (recommended)', path: '/api/reels?page=1&limit=6&mode=recommended' },
  { name: 'GET /api/folders', path: '/api/folders?page=1&limit=24' },
  { name: 'GET /api/folders/:slug', path: (f) => `/api/folders/${encodeURIComponent(f)}` },
  { name: 'GET /api/folders/:slug/images', path: (f) => `/api/folders/${encodeURIComponent(f)}/images?page=1&limit=24` },
  { name: 'GET /api/folders/:slug/stories', path: (f) => `/api/folders/${encodeURIComponent(f)}/stories` },
  { name: 'GET /api/feed/moments', path: '/api/feed/moments' },
  { name: 'GET /api/feed/search', path: '/api/feed/search?q=clip&page=1&limit=24' },
  { name: 'GET /api/places', path: '/api/places' },
  { name: 'GET /api/likes', path: '/api/likes?page=1&limit=24' },
  { name: 'GET /api/collections', path: '/api/collections' }
];

// ---------------------------------------------------------------------------
// server lifecycle
// ---------------------------------------------------------------------------
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), `bench-${LABEL}-${DB}-`));

function serverEnv() {
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    SERVER_PORT: String(PORT),
    DATA_ROOT: dataRoot,
    GALLERY_ROOT: GALLERY,
    DB_DRIVER: DB,
    IMAGE_DETAIL_SOURCE: 'preview',
    DERIVATIVE_MODE: DERIVATIVES,
    LOG_VERBOSE: '0',
    PUBLIC_DEMO_MODE: '0',
    CACHE_KEY_PREFIX: `bench-${LABEL}-${DB}:`,
    OTEL_ENABLED: '0'
  };
  if (DB === 'postgres') {
    env.DATABASE_URL = DATABASE_URL;
  }
  return env;
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: 'pipe' });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
    child.on('error', reject);
  });
}

async function waitForHealth(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/**
 * Wait for the library scan to actually finish.
 *
 * The server scans the gallery root on startup. Measuring while the scan is
 * still running measures the scan, not the database: the endpoint timings are
 * then competing with the scan's own writes. So this waits for the scan run
 * to be recorded as completed and for the live progress to be idle.
 */
async function scanLibrary() {
  const deadline = Date.now() + SCAN_TIMEOUT;
  let last = null;
  while (Date.now() < deadline) {
    const progress = await fetch(`${BASE}/api/scan-progress`).then((r) => r.json()).catch(() => null);
    if (progress) {
      last = progress;
      const done = progress.lastCompletedScan != null && progress.isScanning === false && progress.phase === 'idle';
      if (done) return progress;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error('  the scan did not finish in time; the timings may include the scan');
  return last;
}

async function listFolders() {
  const res = await fetch(`${BASE}/api/folders?page=1&limit=24`).then((r) => r.json()).catch(() => null);
  const items = res?.items ?? res?.folders ?? [];
  return items.map((f) => f.slug).filter(Boolean);
}

/** The number of media items the server says it has indexed. */
async function libraryStatus() {
  const status = await fetch(`${BASE}/api/status`).then((r) => r.json()).catch(() => null);
  if (!status) return null;
  return {
    folders: status.folders ?? null,
    indexedImages: status.indexedImages ?? null,
    indexedVideos: status.indexedVideos ?? null
  };
}

// ---------------------------------------------------------------------------
// timing
// ---------------------------------------------------------------------------
async function timeEndpoint(path) {
  const samples = [];
  let status = 0;
  for (let i = 0; i < ITERATIONS + WARMUP; i += 1) {
    const t0 = process.hrtime.bigint();
    const res = await fetch(`${BASE}${path}`);
    await res.arrayBuffer();
    status = res.status;
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (i >= WARMUP) samples.push(ms);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    status,
    median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    min: sorted[0],
    max: sorted[sorted.length - 1]
  };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
console.error(`[${LABEL}/${DB}] migrating...`);
const migrate = await run(process.execPath, [path.join(APP, 'server', 'dist', 'scripts', 'migrate.js')], serverEnv());
if (migrate.code !== 0) {
  console.error(migrate.out.slice(-2000));
  process.exit(1);
}

console.error(`[${LABEL}/${DB}] starting server on :${PORT}...`);
const server = spawn(process.execPath, [path.join(APP, 'server', 'dist', 'index.js')], {
  env: serverEnv(),
  stdio: 'pipe'
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

const shutdown = () => {
  try { server.kill('SIGTERM'); } catch { /* already gone */ }
};
process.on('exit', shutdown);

try {
  if (!(await waitForHealth())) {
    console.error(serverLog.slice(-3000));
    throw new Error('the server did not become healthy');
  }

  console.error(`[${LABEL}/${DB}] scanning the library...`);
  const scanStart = Date.now();
  const progress = await scanLibrary();
  const scanSeconds = ((Date.now() - scanStart) / 1000).toFixed(1);
  console.error(
    `[${LABEL}/${DB}] scan finished in ${scanSeconds}s ` +
      `(status=${progress?.lastCompletedScan?.status ?? '?'}, ` +
      `scanned=${progress?.lastCompletedScan?.scanned_files ?? '?'})`
  );
  if (progress) {
    console.error(
      `[${LABEL}/${DB}] scan finished in ${scanSeconds}s ` +
        `(status=${progress.lastCompletedScan?.status ?? '?'}, ` +
        `scanned=${progress.lastCompletedScan?.scanned_files ?? '?'})`
    );
  }

  const folders = await listFolders();
  const library = await libraryStatus();
  console.error(
    `[${LABEL}/${DB}] indexed: ${library?.folders ?? '?'} folders, ` +
      `${library?.indexedImages ?? '?'} media items (${library?.indexedVideos ?? '?'} videos)`
  );
  if (folders.length !== 5) {
    console.error(`  !! expected 5 folders, got ${folders.length}`);
  }

  const results = [];
  for (const endpoint of ENDPOINTS) {
    const target = typeof endpoint.path === 'function' ? endpoint.path(folders[0]) : endpoint.path;
    if (typeof endpoint.path === 'function' && !folders[0]) {
      console.error(`  skipping ${endpoint.name}: no folders`);
      continue;
    }
    const stats = await timeEndpoint(target);
    results.push({ name: endpoint.name, ...stats });
    if (stats.status !== 200) {
      console.error(
        `  ${endpoint.name.padEnd(40)} HTTP ${stats.status} — skipped`
      );
      continue;
    }
    console.error(
      `  ${endpoint.name.padEnd(40)} median ${stats.median.toFixed(2)} ms  p95 ${stats.p95.toFixed(2)} ms`
    );
  }

  // The report is emitted as JSON so the driver can build the comparison table.
  console.log(
    JSON.stringify(
      {
        label: LABEL,
        db: DB,
        app: path.basename(APP),
        derivatives: DERIVATIVES,
        folders: folders.length,
        library,
        scanSeconds: Number(scanSeconds),
        results
      },
      null,
      2
    )
  );
} catch (err) {
  console.error(serverLog.slice(-3000));
  console.error(String(err));
  process.exitCode = 1;
} finally {
  shutdown();
  if (!KEEP) fs.rmSync(dataRoot, { recursive: true, force: true });
}
