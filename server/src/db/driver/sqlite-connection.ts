import { DatabaseSync } from 'node:sqlite';

import { sqliteGet, sqliteRun } from './sqlite-raw.js';

/**
 * The connection policy every SQLite connection of the app follows.
 *
 * The policy exists because the same database file is opened by more than one
 * process: the server itself, the migration runner at startup, and whatever
 * tool the operator keeps open next to it. Without an explicit policy the
 * connections disagree with each other:
 *
 *  - a connection that does not wait for a lock fails the write outright
 *    (`SQLITE_BUSY`), even though the lock is released a moment later,
 *  - a file in the rollback journal mode blocks readers for the duration of
 *    every write, and
 *  - the WAL sidecar files are left behind by a process that exits without
 *    checkpointing them.
 *
 * The three settings below fix that:
 *
 *  - `busy_timeout` makes a connection wait for a lock instead of failing,
 *  - `journal_mode = WAL` lets readers work while a writer works, and
 *  - `synchronous = NORMAL` is the durability level WAL is designed for.
 *
 * The migration runner (dbmate) gets the same treatment through the
 * `_busy_timeout` parameter of its connection URL, so a startup migration
 * waits for a lock the same way the runtime connection does.
 */

/**
 * How long a connection waits for a lock held by another connection.
 *
 * Five seconds is long enough to cover the short overlaps of the app's own
 * writes - a scan that commits while a reader is still open - and short
 * enough that a lock held by a stuck process is reported instead of hanging
 * the request forever.
 */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

export interface SqliteConnectionPolicy {
  /** Whether the database is a file (and can therefore use WAL). */
  readonly fileBacked: boolean;
  /** Whether the connection enforces foreign keys. */
  readonly foreignKeys: boolean;
  /** How long the connection waits for a lock. */
  readonly busyTimeoutMs: number;
  /** The journal mode the connection ended up in. */
  readonly journalMode: string;
  /** The durability level of the connection. */
  readonly synchronous: number;
}

export interface SqliteWalCheckpointResult {
  /** Whether a reader kept the checkpoint from completing. */
  readonly busy: number;
  /** The number of frames the WAL held. */
  readonly logFrames: number;
  /** The number of frames that were written back into the main file. */
  readonly checkpointedFrames: number;
  /** Whether the checkpoint wrote the whole WAL back. */
  readonly complete: boolean;
}

export interface OpenSqliteDatabaseOptions {
  /** How long the connection waits for a lock. Defaults to 5 seconds. */
  readonly busyTimeoutMs?: number;
  /** Called once the connection has been configured. */
  readonly onConfigured?: (policy: SqliteConnectionPolicy) => void;
}

interface ForeignKeysPragmaRow {
  foreign_keys?: number;
}

interface BusyTimeoutPragmaRow {
  timeout?: number;
}

interface JournalModePragmaRow {
  journal_mode?: string;
}

interface SynchronousPragmaRow {
  synchronous?: number;
}

interface WalCheckpointPragmaRow {
  busy?: number;
  log?: number;
  checkpointed?: number;
}

/**
 * The journal mode the database is in right now.
 *
 * An in-memory database reports `memory`, a file that cannot use WAL reports
 * the mode it stayed in.
 */
export function readSqliteJournalMode(database: DatabaseSync): string {
  const row = sqliteGet(database, 'PRAGMA journal_mode') as JournalModePragmaRow | undefined;
  return (row?.journal_mode ?? 'unknown').toLowerCase();
}

/**
 * Writes the WAL back into the main database file.
 *
 * Returns `null` when the database is not in WAL mode - there is nothing to
 * write back then.
 *
 * The checkpoint is incomplete when another connection still holds a read
 * transaction open: SQLite cannot move the frames out of the WAL while a
 * reader may still need them. The caller reports that, because it decides
 * whether a backup of the main file alone is complete.
 */
export function checkpointSqliteWal(database: DatabaseSync): SqliteWalCheckpointResult | null {
  if (readSqliteJournalMode(database) !== 'wal') {
    return null;
  }

  const row = sqliteGet(database, 'PRAGMA wal_checkpoint(TRUNCATE)') as WalCheckpointPragmaRow | undefined;
  const busy = row?.busy ?? 0;
  const logFrames = row?.log ?? 0;
  const checkpointedFrames = row?.checkpointed ?? 0;

  return {
    busy,
    logFrames,
    checkpointedFrames,
    complete: busy === 0 && checkpointedFrames === logFrames
  };
}

/**
 * Switches a file-backed database to WAL, if it can.
 *
 * WAL is best-effort: a database on a filesystem that cannot provide it -
 * or one that another connection currently holds open - keeps the journal
 * mode it had. The caller logs the resolved mode instead of assuming that WAL
 * is active, because the two modes have different backup requirements.
 */
function tryEnableWal(database: DatabaseSync): string {
  try {
    const row = sqliteGet(database, 'PRAGMA journal_mode = WAL') as JournalModePragmaRow | undefined;
    return (row?.journal_mode ?? readSqliteJournalMode(database)).toLowerCase();
  } catch {
    // The database is locked, or the filesystem refuses the switch. Either
    // way the connection stays usable in the mode it had.
    return readSqliteJournalMode(database);
  }
}

/**
 * Applies the connection policy and reports what the connection ended up with.
 *
 * The order matters:
 *
 *  1. `busy_timeout` goes first, because every step below may have to wait
 *     for another process that still holds the database,
 *  2. the journal mode is resolved afterwards, and
 *  3. `synchronous` is only lowered to `NORMAL` once WAL is actually active.
 *     Lowering it without WAL would make the rollback journal lose committed
 *     transactions on a power loss.
 */
export function configureSqliteConnection(
  database: DatabaseSync,
  options: { fileBacked: boolean; busyTimeoutMs?: number }
): SqliteConnectionPolicy {
  const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS));

  sqliteRun(database, `PRAGMA busy_timeout = ${busyTimeoutMs}`);
  sqliteRun(database, 'PRAGMA foreign_keys = ON');

  const journalMode = options.fileBacked ? tryEnableWal(database) : readSqliteJournalMode(database);

  if (journalMode === 'wal') {
    sqliteRun(database, 'PRAGMA synchronous = NORMAL');
  }

  const foreignKeysRow = sqliteGet(database, 'PRAGMA foreign_keys') as ForeignKeysPragmaRow | undefined;
  const busyTimeoutRow = sqliteGet(database, 'PRAGMA busy_timeout') as BusyTimeoutPragmaRow | undefined;
  const synchronousRow = sqliteGet(database, 'PRAGMA synchronous') as SynchronousPragmaRow | undefined;

  return {
    fileBacked: options.fileBacked,
    foreignKeys: foreignKeysRow?.foreign_keys === 1,
    busyTimeoutMs: busyTimeoutRow?.timeout ?? busyTimeoutMs,
    journalMode,
    synchronous: synchronousRow?.synchronous ?? 0
  };
}

/**
 * Opens a database and applies the connection policy to it.
 *
 * Every connection to the gallery database goes through here: the runtime
 * connection of the server and the short-lived connections of the migration
 * bootstrap. A connection that skipped the policy would be the odd one out -
 * it would fail on a lock the others wait for, and it would write to a
 * database whose journal mode differs from the one the server expects.
 */
export function openSqliteDatabase(
  databasePath: string,
  options: OpenSqliteDatabaseOptions = {}
): DatabaseSync {
  const database = new DatabaseSync(databasePath);

  try {
    const policy = configureSqliteConnection(database, {
      fileBacked: databasePath !== ':memory:',
      busyTimeoutMs: options.busyTimeoutMs
    });

    options.onConfigured?.(policy);

    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
