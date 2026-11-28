#!/usr/bin/env node
/**
 * bench-compare.mjs — run the database benchmark across both applications and
 * the engines each of them actually supports, and print the comparison.
 *
 *   node scripts/bench-compare.mjs \
 *     --hypergram /path/to/hypergram --foldergram /path/to/upstream \
 *     --gallery /path/to/gallery --pg-host 127.0.0.1 --pg-port 55432 \
 *     --pg-user hypergram --pg-base hypergram
 *
 * Each PostgreSQL run gets a fresh database, so every measurement starts from
 * the same empty schema.
 *
 * Upstream Foldergram at 890f521 is SQLite-only — it has no `pg` dependency and
 * never reads `DB_DRIVER`. The matrix therefore contains only configurations
 * that really exist, and the harness verifies which engine each server used
 * and refuses to report an arm that did not get the engine it asked for.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const serverRequire = createRequire(path.join(REPO_HOLDER(), 'server', 'package.json'));
const pg = serverRequire('pg');

function REPO_HOLDER() {
  return path.dirname(new URL(import.meta.url).pathname) + '/..';
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const HYPERGRAM = arg('hypergram');
const FOLDERGRAM = arg('foldergram');
const GALLERY = arg('gallery');
const PG_HOST = arg('pg-host', '127.0.0.1');
const PG_PORT = Number(arg('pg-port', 5432));
const PG_USER = arg('pg-user', 'hypergram');
const PG_BASE = arg('pg-base', 'hypergram');
const ITERATIONS = Number(arg('iterations', 40));
const WARMUP = Number(arg('warmup', 5));
const DERIVATIVES = arg('derivatives', 'lazy');
const REPEATS = Number(arg('repeats', 1));

if (!HYPERGRAM || !FOLDERGRAM || !GALLERY) {
  console.error('usage: bench-compare.mjs --hypergram DIR --foldergram DIR --gallery DIR [--pg-host H --pg-port P --pg-user U --pg-base B]');
  process.exit(2);
}

async function freshDatabase(name) {
  const admin = new pg.Client({ host: PG_HOST, port: PG_PORT, user: PG_USER, database: 'postgres' });
  await admin.connect();
  // A server left behind by an interrupted run still holds the database open,
  // and PostgreSQL refuses to drop a database that has other sessions on it.
  await admin.query(
    'SELECT pg_terminate_backend(pid) FROM pg_stat_activity ' +
      'WHERE datname = $1 AND pid <> pg_backend_pid()',
    [name]
  );
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  return `postgresql://${PG_USER}@${PG_HOST}:${PG_PORT}/${name}?sslmode=disable`;
}

/**
 * Each application is measured on the engines it actually supports.
 *
 * Upstream Foldergram at 890f521 is SQLite-only: it has no `pg` dependency and
 * never reads `DB_DRIVER`. Asking it for PostgreSQL hands back SQLite under a
 * PostgreSQL label, and the two columns then look like an engine comparison
 * while being the same configuration measured twice. So the matrix only
 * contains configurations that really exist.
 */
const MATRIX = [
  { app: HYPERGRAM, label: 'Hypergram', engines: ['postgres', 'sqlite'] },
  { app: FOLDERGRAM, label: 'Foldergram', engines: ['sqlite'] }
];

function runHarness(app, label, db, port, databaseUrl) {
  return new Promise((resolve, reject) => {
    const args = [
      path.join(REPO_HOLDER(), 'scripts', 'bench-app-db.mjs'),
      '--app', app,
      '--label', label,
      '--db', db,
      '--gallery', GALLERY,
      '--port', String(port),
      '--iterations', String(ITERATIONS),
      '--warmup', String(WARMUP),
      '--derivatives', DERIVATIVES
    ];
    if (databaseUrl) args.push('--database-url', databaseUrl);

    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => {
      // Stream it as it arrives. A run that takes ten minutes and prints
      // nothing is a run nobody can supervise.
      process.stderr.write(d.toString());
    });
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${label}/${db} failed (exit ${code})`));
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch (parseErr) {
        reject(new Error(`${label}/${db}: could not parse the report: ${parseErr.message}\n${out.slice(0, 500)}`));
      }
    });
    child.on('error', reject);
  });
}

const RUNS = [];
let port = 4181;

for (let repeat = 0; repeat < REPEATS; repeat += 1) {
  // Alternate the order so neither application is always measured second on a
  // warm cache.
  const order = repeat % 2 === 0 ? MATRIX : [...MATRIX].reverse();

  for (const entry of order) {
    for (const db of entry.engines) {
      let url = null;
      if (db === 'postgres') {
        url = await freshDatabase(`bench_${entry.label.toLowerCase()}_${db}`);
      }
      console.error(`\n=== ${entry.label} on ${db} (pass ${repeat + 1}/${REPEATS}) ===`);
      const report = await runHarness(entry.app, entry.label, db, port, url);
      RUNS.push(report);
      port += 1;
    }
  }
}

// ---------------------------------------------------------------------------
// the table
// ---------------------------------------------------------------------------
/** The configurations of the matrix, in the order they are reported. */
const CONFIGS = [];
for (const entry of MATRIX) {
  for (const engine of entry.engines) {
    CONFIGS.push({ label: entry.label, engine });
  }
}

const endpointNames = RUNS[0].results.map((r) => r.name);
const fmt = (n) => n.toFixed(2);

/**
 * The mean over the passes of this configuration.
 *
 * An endpoint that answered with anything but 200 has no timing: it is
 * reported as the status it answered with, not silently dropped, because a
 * dropped cell is a hole in the table that nobody notices.
 */
function cell(label, engine, index, field = 'median') {
  const runs = RUNS.filter((r) => r.label === label && r.engine === engine);
  const answers = runs.map((r) => r.results[index]).filter(Boolean);
  const values = answers.filter((r) => r.status === 200).map((r) => r[field]);
  if (!values.length) {
    const status = answers.length ? answers[0].status : 'missing';
    return `n/a (HTTP ${status})`;
  }
  return `${fmt(values.reduce((a, b) => a + b, 0) / values.length)} ms`;
}

const header = ['Endpoint', ...CONFIGS.map((c) => `${c.label} · ${c.engine}`)];
console.log('\n### Hypergram vs Foldergram — database-backed endpoints\n');
console.log(
  `Library: ${GALLERY}. ${ITERATIONS} timed requests per endpoint per pass, ` +
  `${REPEATS} pass(es), mean reported. Derivatives: ${DERIVATIVES}.\n`
);
console.log(`| ${header.join(' | ')} |`);
console.log(`| ${header.map((_, i) => (i === 0 ? '---' : '---:')).join(' | ')} |`);

for (let i = 0; i < endpointNames.length; i += 1) {
  const cells = CONFIGS.map((cfg) => cell(cfg.label, cfg.engine, i));
  console.log(`| ${endpointNames[i]} | ${cells.join(' | ')} |`);
}

console.log('\n### p95\n');
console.log(`| ${header.join(' | ')} |`);
console.log(`| ${header.map((_, i) => (i === 0 ? '---' : '---:')).join(' | ')} |`);
for (let i = 0; i < endpointNames.length; i += 1) {
  const cells = CONFIGS.map((cfg) => cell(cfg.label, cfg.engine, i, 'p95'));
  console.log(`| ${endpointNames[i]} | ${cells.join(' | ')} |`);
}

console.log('\n### what was indexed\n');
console.log('| Configuration | Engine in use | Folders | Media items | Scan |');
console.log('| --- | --- | ---: | ---: | ---: |');
for (const report of RUNS) {
  console.log(
    `| ${report.label} · ${report.engine} (pass) | ${report.engine} | ` +
      `${report.library?.folders ?? '?'} | ` +
      `${report.library?.indexedImages ?? '?'} | ${report.scanSeconds ?? '?'} s |`
  );
}

fs.writeFileSync(
  path.join(os.tmpdir(), 'hypergram-bench-compare.json'),
  JSON.stringify({ runs: RUNS, endpointNames, configs: CONFIGS }, null, 2)
);

// ---------------------------------------------------------------------------
// the run is only worth reporting if every cell was measured
// ---------------------------------------------------------------------------
const failures = [];
for (const report of RUNS) {
  for (const result of report.results) {
    if (result.status !== 200) {
      failures.push(
        `${report.label} · ${report.engine}: ${result.name} answered HTTP ${result.status}`
      );
    }
  }
}
if (failures.length) {
  console.error('\n!! These endpoints did not answer 200 — the table has holes:\n');
  for (const failure of failures) console.error(`   ${failure}`);
  console.error('');
  process.exitCode = 1;
}
console.log('');

