#!/usr/bin/env node
/**
 * bench-compare.mjs — run the database benchmark across both applications and
 * both database engines, and print the comparison.
 *
 *   node scripts/bench-compare.mjs \
 *     --hypergram /path/to/hypergram --foldergram /path/to/upstream \
 *     --gallery /path/to/gallery --pg-host 127.0.0.1 --pg-port 55432 \
 *     --pg-user hypergram --pg-base hypergram
 *
 * Each PostgreSQL run gets a fresh database, so every measurement starts from
 * the same empty schema.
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
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  return `postgresql://${PG_USER}@${PG_HOST}:${PG_PORT}/${name}?sslmode=disable`;
}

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
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      process.stderr.write(err);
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

const FORWARD = [[HYPERGRAM, 'Hypergram'], [FOLDERGRAM, 'Foldergram']];
const BACKWARD = [[FOLDERGRAM, 'Foldergram'], [HYPERGRAM, 'Hypergram']];

for (let repeat = 0; repeat < REPEATS; repeat += 1) {
  // Alternate the order so neither application is always measured second on a
  // warm cache.
  const order = repeat % 2 === 0 ? FORWARD : BACKWARD;

  for (const [app, label] of order) {
    for (const db of ['sqlite', 'postgres']) {
      let url = null;
      if (db === 'postgres') {
        url = await freshDatabase(`bench_${label.toLowerCase()}_${db}`);
      }
      console.error(`\n=== ${label} on ${db} (pass ${repeat + 1}/${REPEATS}) ===`);
      const report = await runHarness(app, label, db, port, url);
      RUNS.push(report);
      port += 1;
    }
  }
}

// ---------------------------------------------------------------------------
// the table
// ---------------------------------------------------------------------------
const CONFIGS = ['Hypergram · sqlite', 'Hypergram · postgres',
                 'Foldergram · sqlite', 'Foldergram · postgres'];

const endpointNames = RUNS[0].results.map((r) => r.name);
const fmt = (n) => n.toFixed(2);

/** The mean of every pass that measured this configuration. */
function cell(label, db, index, field = 'median') {
  const runs = RUNS.filter((r) => r.label === label && r.db === db);
  const values = runs
    .map((r) => r.results[index])
    .filter((r) => r && r.status === 200)
    .map((r) => r[field]);
  if (!values.length) return 'n/a';
  return `${fmt(values.reduce((a, b) => a + b, 0) / values.length)} ms`;
}

const header = ['Endpoint', ...CONFIGS];
console.log('\n### Hypergram vs Foldergram — database-backed endpoints\n');
console.log(
  `Library: ${GALLERY}. ${ITERATIONS} timed requests per endpoint per pass, ` +
  `${REPEATS} pass(es), mean reported. Derivatives: ${DERIVATIVES}.\n`
);
console.log(`| ${header.join(' | ')} |`);
console.log(`| ${header.map((_, i) => (i === 0 ? '---' : '---:')).join(' | ')} |`);

for (let i = 0; i < endpointNames.length; i += 1) {
  const cells = CONFIGS.map((cfg) => {
    const [label, db] = cfg.split(' · ');
    return cell(label, db, i);
  });
  console.log(`| ${endpointNames[i]} | ${cells.join(' | ')} |`);
}

console.log('\n### p95\n');
console.log(`| ${header.join(' | ')} |`);
console.log(`| ${header.map((_, i) => (i === 0 ? '---' : '---:')).join(' | ')} |`);
for (let i = 0; i < endpointNames.length; i += 1) {
  const cells = CONFIGS.map((cfg) => {
    const [label, db] = cfg.split(' · ');
    return cell(label, db, i, 'p95');
  });
  console.log(`| ${endpointNames[i]} | ${cells.join(' | ')} |`);
}

console.log('\n### what was indexed\n');
console.log('| Configuration | Folders | Media items | Scan |');
console.log('| --- | ---: | ---: | ---: |');
for (const report of RUNS) {
  console.log(
    `| ${report.label} · ${report.db} (pass) | ${report.library?.folders ?? '?'} | ` +
      `${report.library?.indexedImages ?? '?'} | ${report.scanSeconds ?? '?'} s |`
  );
}

fs.writeFileSync(
  path.join(os.tmpdir(), 'hypergram-bench-compare.json'),
  JSON.stringify({ runs: RUNS, endpointNames }, null, 2)
);
console.log('\n');
