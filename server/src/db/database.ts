import { appConfig } from '../config/env.js';
import { SqliteDriver } from './driver/sqlite-driver.js';
import { PostgresDriver } from './driver/postgres-driver.js';
import { openSqliteDatabase, type SqliteConnectionPolicy } from './driver/sqlite-connection.js';
import type { IDbDriver } from './driver/types.js';
import { ensurePostgresExtensions, runStartupMigrations } from './migration.js';
import { assertNoLegacySchema } from './schema-compat.js';
import { schemaSql } from './schema.js';
import { log } from '../services/log-service.js';
import { storageService } from '../services/storage-service.js';

/**
 * Reports the connection policy the SQLite connection ended up with.
 *
 * The journal mode is the part worth logging: a file that could not use WAL
 * stays in the rollback journal mode, and the two modes have different
 * backup requirements. Logging the resolved mode says which one it is
 * instead of assuming WAL.
 */
function logConnectionPolicy(policy: SqliteConnectionPolicy): void {
  const meta = {
    busyTimeoutMs: policy.busyTimeoutMs,
    foreignKeys: policy.foreignKeys ? 'ON' : 'OFF'
  };

  if (policy.fileBacked && policy.journalMode !== 'wal') {
    log.info(
      `SQLite WAL mode is unavailable; continuing with ${policy.journalMode.toUpperCase()} journal mode`,
      meta
    );
    return;
  }

  log.info(`SQLite journal mode: ${policy.journalMode.toUpperCase()}`, meta);
}

class DatabaseManager {
  private driverPromise: Promise<IDbDriver> | null = null;

  getConnection(): Promise<IDbDriver> {
    if (!this.driverPromise) {
      this.driverPromise = this.initialize();
    }
    return this.driverPromise;
  }

  /**
   * Closes the underlying driver (and with it the PostgreSQL connection pool).
   * Used for graceful shutdown and by the test harness to release handles
   * deterministically.
   *
   * For SQLite this also writes the write-ahead log back into the main
   * database file, so the `-wal` and `-shm` sidecar files do not stay behind
   * and a backup of the main file alone is complete.
   */
  async close(): Promise<void> {
    if (!this.driverPromise) {
      return;
    }

    const driver = await this.driverPromise;
    this.driverPromise = null;
    await driver.close();
  }

  private async initialize(): Promise<IDbDriver> {
    if (appConfig.dbDriver === 'postgres') {
      // The migrations need `pg_trgm`; the extension is created here and not
      // inside a migration, because `CREATE EXTENSION` takes a catalog lock.
      await ensurePostgresExtensions(appConfig.databaseUrl!);
      runStartupMigrations({ dialect: 'postgres' });
      return new PostgresDriver(appConfig.databaseUrl!);
    }

    const databasePath = storageService.getDatabasePath();

    if (databasePath === ':memory:') {
      const db = openSqliteDatabase(databasePath, { onConfigured: logConnectionPolicy });
      db.exec(schemaSql);
      return new SqliteDriver(db);
    }

    runStartupMigrations({ databasePath, dialect: 'sqlite' });
    const db = openSqliteDatabase(databasePath, { onConfigured: logConnectionPolicy });
    assertNoLegacySchema(db);
    return new SqliteDriver(db);
  }
}

export const databaseManager = new DatabaseManager();
