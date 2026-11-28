import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { afterEach, describe, expect, it } from 'vitest';

import {
  checkpointSqliteWal,
  configureSqliteConnection,
  openSqliteDatabase,
  SQLITE_BUSY_TIMEOUT_MS
} from '../src/db/driver/sqlite-connection.js';

/**
 * The SQLite connection policy.
 *
 * The same database file is opened by the server, by the migration runner at
 * startup, and by whatever tool the operator keeps open next to it. These
 * tests pin the policy that keeps those connections from disagreeing with
 * each other: a connection that waits for a lock instead of failing, a file
 * in WAL mode so a reader does not block the writer, and a checkpoint on
 * shutdown so the WAL does not outlive the process.
 */

const tempDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hypergram-sqlite-'));
  tempDirectories.push(directory);
  return directory;
}

function waitForWorkerMessage(worker: Worker, expected: string): Promise<void> {
  return new Promise((resolve, reject) => {
    function cleanup(): void {
      worker.off('message', onMessage);
      worker.off('error', onError);
    }

    function onMessage(message: unknown): void {
      if (message === expected) {
        cleanup();
        resolve();
      }
    }

    function onError(error: Error): void {
      cleanup();
      reject(error);
    }

    worker.on('message', onMessage);
    worker.on('error', onError);
  });
}

/**
 * A second connection that holds a write lock for a while.
 *
 * The lock is what a concurrent process looks like to the connection under
 * test: without the busy timeout the write fails at once, with it the write
 * waits for the lock to be released.
 */
function startLockWorker(databasePath: string, holdMs: number): Worker {
  const source = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');

    const database = new DatabaseSync(workerData.databasePath);

    parentPort.once('message', () => {
      database.exec('BEGIN IMMEDIATE');
      parentPort.postMessage('locked');

      setTimeout(() => {
        database.exec('ROLLBACK');
        database.close();
        parentPort.postMessage('released');
      }, workerData.holdMs);
    });
  `;

  return new Worker(source, {
    eval: true,
    workerData: { databasePath, holdMs }
  });
}

async function acquireWorkerLock(worker: Worker): Promise<void> {
  const locked = waitForWorkerMessage(worker, 'locked');
  worker.postMessage('lock');
  await locked;
}

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true }))
  );
});

describe('sqlite connection policy', () => {
  it('configures a file-backed database with WAL, foreign keys, a busy timeout, and NORMAL synchronous mode', async () => {
    const tempRoot = await createTempDirectory();
    const databasePath = path.join(tempRoot, 'gallery.sqlite');

    const database = openSqliteDatabase(databasePath);

    try {
      expect(database.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
      expect(database.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: SQLITE_BUSY_TIMEOUT_MS });
      expect(database.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
      expect(database.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 1 });
    } finally {
      database.close();
    }
  });

  it('configures an in-memory database without forcing WAL mode', async () => {
    const database = openSqliteDatabase(':memory:');

    try {
      expect(database.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
      expect(database.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: SQLITE_BUSY_TIMEOUT_MS });
      expect(database.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'memory' });
    } finally {
      database.close();
    }
  });

  it('reports the policy the connection ended up with', async () => {
    const tempRoot = await createTempDirectory();
    const databasePath = path.join(tempRoot, 'gallery.sqlite');

    let observed: ReturnType<typeof configureSqliteConnection> | undefined;

    const database = openSqliteDatabase(databasePath, {
      onConfigured: (policy) => {
        observed = policy;
      }
    });

    try {
      expect(observed).toEqual({
        fileBacked: true,
        foreignKeys: true,
        busyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS,
        journalMode: 'wal',
        synchronous: 1
      });
    } finally {
      database.close();
    }
  });

  it('waits for a short write lock and then completes the write', async () => {
    const tempRoot = await createTempDirectory();
    const databasePath = path.join(tempRoot, 'gallery.sqlite');
    const database = openSqliteDatabase(databasePath);

    database.exec('CREATE TABLE lock_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)');

    const worker = startLockWorker(databasePath, 400);

    try {
      await acquireWorkerLock(worker);

      const released = waitForWorkerMessage(worker, 'released');
      database.prepare('INSERT INTO lock_probe(value) VALUES (?)').run('writer-completed');
      await released;

      expect(database.prepare('SELECT COUNT(*) AS count FROM lock_probe').get()).toEqual({ count: 1 });
    } finally {
      database.close();
      await worker.terminate();
    }
  });

  it('fails with a controlled lock error after the busy timeout and remains usable', async () => {
    const tempRoot = await createTempDirectory();
    const databasePath = path.join(tempRoot, 'gallery.sqlite');
    const database = openSqliteDatabase(databasePath, { busyTimeoutMs: 200 });

    database.exec('CREATE TABLE lock_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)');

    const worker = startLockWorker(databasePath, 900);

    try {
      await acquireWorkerLock(worker);

      const startedAt = Date.now();
      expect(() => {
        database.prepare('INSERT INTO lock_probe(value) VALUES (?)').run('blocked-writer');
      }).toThrow(/locked|busy/i);
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeGreaterThanOrEqual(100);
      expect(elapsedMs).toBeLessThan(2000);

      // The connection is still usable once the lock is gone.
      await waitForWorkerMessage(worker, 'released');
      database.prepare('INSERT INTO lock_probe(value) VALUES (?)').run('retry-completed');
      expect(database.prepare('SELECT COUNT(*) AS count FROM lock_probe').get()).toEqual({ count: 1 });
    } finally {
      database.close();
      await worker.terminate();
    }
  });
});

describe('sqlite WAL checkpoint', () => {
  it('reports no checkpoint for a database that is not in WAL mode', async () => {
    const database = openSqliteDatabase(':memory:');

    try {
      expect(checkpointSqliteWal(database)).toBeNull();
    } finally {
      database.close();
    }
  });

  it('writes the WAL back into the main database file', async () => {
    const tempRoot = await createTempDirectory();
    const databasePath = path.join(tempRoot, 'gallery.sqlite');
    const database = openSqliteDatabase(databasePath);

    try {
      database.exec('CREATE TABLE probe (value TEXT NOT NULL)');
      database.prepare('INSERT INTO probe(value) VALUES (?)').run('committed');

      const checkpoint = checkpointSqliteWal(database);

      expect(checkpoint).toMatchObject({ busy: 0, complete: true });
    } finally {
      database.close();
    }
  });

  it('reports an incomplete checkpoint while another connection pins the WAL', async () => {
    const tempRoot = await createTempDirectory();
    const databasePath = path.join(tempRoot, 'gallery.sqlite');
    const database = openSqliteDatabase(databasePath);

    try {
      database.exec('CREATE TABLE probe (value TEXT NOT NULL)');
      database.prepare('INSERT INTO probe(value) VALUES (?)').run('committed');
      database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();

      // A reader that keeps its transaction open holds the WAL frames the
      // checkpoint would have to move.
      const reader = openSqliteDatabase(databasePath);
      reader.exec('BEGIN');
      reader.prepare('SELECT COUNT(*) AS count FROM probe').get();

      try {
        database.prepare('INSERT INTO probe(value) VALUES (?)').run('wal-only');

        const checkpoint = checkpointSqliteWal(database);

        expect(checkpoint).toMatchObject({ busy: 1, complete: false });
        expect(checkpoint?.logFrames).toBeGreaterThan(0);
      } finally {
        reader.exec('ROLLBACK');
        reader.close();
      }
    } finally {
      database.close();
    }
  });
});
