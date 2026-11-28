import { describe, expect, it } from 'vitest';

import { createDatabaseHarness, type DatabaseHarness } from './helpers/db-harness.js';

/**
 * The backlog is the number the whole fix turns on.
 *
 * The queue depth says what the worker is about to do; the backlog says what
 * it is *not* going to do unless something puts it in the queue. It has to
 * be right, because it is the only thing that says a queue that went idle
 * is not doing its job.
 */

type StorageModule = typeof import('../../plugins/ai-analysis/src/storage.js');
type DriverModule = typeof import('../src/db/driver/types.js');

type Driver = DriverModule['IDbDriver'];

async function createHarness(): Promise<DatabaseHarness> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) return createDatabaseHarness();
  return createDatabaseHarness({ dialect: 'postgres', databaseUrl });
}

async function insertFolder(driver: Driver, slug: string): Promise<number> {
  const existing = await driver.queryOne<{ id: number }>(`SELECT id FROM folders WHERE slug = ?`, [slug]);
  if (existing) return existing.id;

  await driver.execute(
    `INSERT INTO folders (slug, name, folder_path, role, updated_at)
     VALUES (?, ?, ?, 'normal', CURRENT_TIMESTAMP)`,
    [slug, slug, `/gallery/${slug}`]
  );

  const row = await driver.queryOne<{ id: number }>(`SELECT id FROM folders WHERE slug = ?`, [slug]);
  return row?.id ?? 0;
}

async function insertVideo(
  driver: Driver,
  relativePath: string,
  options: { aiStatus?: string | null; mediaType?: string } = {}
): Promise<number> {
  const folderId = await insertFolder(driver, relativePath.split('/')[0] ?? 'a');
  const mediaType = options.mediaType ?? 'video';
  const aiStatus = options.aiStatus === undefined ? null : options.aiStatus;

  await driver.execute(
    `INSERT INTO images (
       folder_id, filename, extension, relative_path, absolute_path, file_size, width, height,
       media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
       thumbnail_path, preview_path, ai_status
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      folderId,
      relativePath.split('/').pop() ?? relativePath,
      'mp4',
      relativePath,
      `/gallery/${relativePath}`,
      1024,
      1920,
      1080,
      mediaType,
      'video/mp4',
      `fingerprint-${relativePath}`,
      1_700_000_000_000,
      '2026-01-01T00:00:00.000Z',
      1_700_000_000_000,
      `thumbnails/${relativePath}.jpg`,
      `previews/${relativePath}.jpg`,
      aiStatus
    ]
  );

  const row = await driver.queryOne<{ id: number }>(`SELECT id FROM images WHERE relative_path = ?`, [
    relativePath
  ]);
  return row?.id ?? 0;
}

describe('the backlog of the library', () => {
  it('counts what still needs an analysis', async () => {
    const harness = await createHarness();
    try {
      const { databaseManager } = await import('../src/db/database.js');
      const driver = await databaseManager.getConnection();
      const storage: StorageModule = await import('../../plugins/ai-analysis/src/storage.js');

      await insertVideo(driver, 'a/never.mp4', { aiStatus: null });
      await insertVideo(driver, 'a/other-never.mp4', { aiStatus: null });
      await insertVideo(driver, 'a/done.mp4', { aiStatus: 'ok' });
      await insertVideo(driver, 'a/queued.mp4', { aiStatus: 'pending' });
      await insertVideo(driver, 'a/broken.mp4', { aiStatus: 'failed' });
      // A picture is not part of the analysis queue.
      await insertVideo(driver, 'a/photo.jpg', { aiStatus: null, mediaType: 'image' });

      const backlog = await storage.getAnalysisBacklog({ maxAttempts: 3 });

      expect(backlog.unanalysed).toBe(2);
      expect(backlog.ok).toBe(1);
      expect(backlog.pending).toBe(1);
      expect(backlog.failed).toBe(1);
      // The failure has attempts left, so it is due for a retry.
      expect(backlog.retryableFailed).toBe(1);
      expect(backlog.parkedFailed).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it('counts a failure that ran out of attempts as parked', async () => {
    const harness = await createHarness();
    try {
      const { databaseManager } = await import('../src/db/database.js');
      const driver = await databaseManager.getConnection();
      const storage: StorageModule = await import('../../plugins/ai-analysis/src/storage.js');

      await insertVideo(driver, 'b/broken.mp4', { aiStatus: 'failed' });
      await driver.execute(`UPDATE images SET ai_attempts = 3 WHERE relative_path = ?`, ['b/broken.mp4']);

      const backlog = await storage.getAnalysisBacklog({ maxAttempts: 3 });

      expect(backlog.failed).toBe(1);
      expect(backlog.retryableFailed).toBe(0);
      expect(backlog.parkedFailed).toBe(1);
    } finally {
      await harness.close();
    }
  });

  it('counts a failure that waits for its backoff as retryable', async () => {
    const harness = await createHarness();
    try {
      const { databaseManager } = await import('../src/db/database.js');
      const driver = await databaseManager.getConnection();
      const storage: StorageModule = await import('../../plugins/ai-analysis/src/storage.js');

      await insertVideo(driver, 'b/waiting.mp4', { aiStatus: 'failed' });
      await driver.execute(
        `UPDATE images SET ai_attempts = 1, ai_next_attempt_at = ? WHERE relative_path = ?`,
        ['2026-12-01T00:00:00.000Z', 'b/waiting.mp4']
      );

      const backlog = await storage.getAnalysisBacklog({ maxAttempts: 3 });

      // It has not run out of attempts: it is waiting for its turn, which is
      // a different thing from being parked.
      expect(backlog.failed).toBe(1);
      expect(backlog.retryableFailed).toBe(1);
      expect(backlog.parkedFailed).toBe(0);
    } finally {
      await harness.close();
    }
  });
});

describe('the sweep puts the backlog in the queue', () => {
  it('queues only the videos nobody has analysed', async () => {
    const harness = await createHarness();
    try {
      const { databaseManager } = await import('../src/db/database.js');
      const driver = await databaseManager.getConnection();
      const storage: StorageModule = await import('../../plugins/ai-analysis/src/storage.js');

      await insertVideo(driver, 'c/never.mp4', { aiStatus: null });
      await insertVideo(driver, 'c/done.mp4', { aiStatus: 'ok' });
      await insertVideo(driver, 'c/queued.mp4', { aiStatus: 'pending' });

      const queued = await storage.markUnanalysedPending(10);

      expect(queued).toBe(1);
      const rows = await driver.query<{ relative_path: string; ai_status: string }>(
        `SELECT relative_path, ai_status FROM images ORDER BY id`
      );
      const byPath = new Map(rows.rows.map((row) => [row.relative_path, row.ai_status]));
      expect(byPath.get('c/never.mp4')).toBe('pending');
      expect(byPath.get('c/done.mp4')).toBe('ok');
      expect(byPath.get('c/queued.mp4')).toBe('pending');
    } finally {
      await harness.close();
    }
  });

  it('is bounded, so a backlog is worked off at a steady rate', async () => {
    const harness = await createHarness();
    try {
      const { databaseManager } = await import('../src/db/database.js');
      const driver = await databaseManager.getConnection();
      const storage: StorageModule = await import('../../plugins/ai-analysis/src/storage.js');

      for (let index = 0; index < 5; index += 1) {
        await insertVideo(driver, `d/${index}.mp4`, { aiStatus: null });
      }

      expect(await storage.markUnanalysedPending(2)).toBe(2);

      const row = await driver.queryOne<{ n: number }>(
        `SELECT COUNT(*) as n FROM images WHERE ai_status = 'pending'`
      );
      expect(Number(row?.n ?? 0)).toBe(2);
    } finally {
      await harness.close();
    }
  });
});

describe('a failure is retried, not forgotten', () => {
  it('counts the attempts and schedules the next one', async () => {
    const harness = await createHarness();
    try {
      const { databaseManager } = await import('../src/db/database.js');
      const driver = await databaseManager.getConnection();
      const storage: StorageModule = await import('../../plugins/ai-analysis/src/storage.js');

      const imageId = await insertVideo(driver, 'e/broken.mp4', { aiStatus: 'running' });

      expect(await storage.recordAttempt(imageId)).toBe(1);
      expect(await storage.recordAttempt(imageId)).toBe(2);

      await storage.markFailed(imageId, 'llm json parse failed', {
        attempts: 2,
        nextAttemptAt: '2026-11-28T12:30:00.000Z'
      });

      const row = await driver.queryOne<{
        ai_status: string;
        ai_error: string;
        ai_attempts: number;
        ai_next_attempt_at: string;
      }>(
        `SELECT ai_status, ai_error, ai_attempts, ai_next_attempt_at FROM images WHERE id = ?`,
        [imageId]
      );

      expect(row?.ai_status).toBe('failed');
      expect(row?.ai_error).toBe('llm json parse failed');
      expect(Number(row?.ai_attempts)).toBe(2);
      expect(row?.ai_next_attempt_at).toBe('2026-11-28T12:30:00.000Z');
    } finally {
      await harness.close();
    }
  });

  it('waits for the backoff before trying again', async () => {
    const harness = await createHarness();
    try {
      const { databaseManager } = await import('../src/db/database.js');
      const driver = await databaseManager.getConnection();
      const storage: StorageModule = await import('../../plugins/ai-analysis/src/storage.js');

      await insertVideo(driver, 'f/waiting.mp4', { aiStatus: 'failed' });
      await driver.execute(`UPDATE images SET ai_attempts = 1, ai_next_attempt_at = ? WHERE relative_path = ?`, [
        '2026-12-01T00:00:00.000Z',
        'f/waiting.mp4'
      ]);

      // The backoff has not elapsed: the video is not due yet.
      const queued = await storage.markRetryableFailedPending(
        10,
        3,
        new Date('2026-11-28T12:00:00.000Z')
      );
      expect(queued).toBe(0);

      // It is due once the backoff has elapsed.
      const queuedLater = await storage.markRetryableFailedPending(
        10,
        3,
        new Date('2026-12-02T00:00:00.000Z')
      );
      expect(queuedLater).toBe(1);
    } finally {
      await harness.close();
    }
  });

  it('does not retry a video that ran out of attempts', async () => {
    const harness = await createHarness();
    try {
      const { databaseManager } = await import('../src/db/database.js');
      const driver = await databaseManager.getConnection();
      const storage: StorageModule = await import('../../plugins/ai-analysis/src/storage.js');

      await insertVideo(driver, 'g/parked.mp4', { aiStatus: 'failed' });
      await driver.execute(`UPDATE images SET ai_attempts = 3 WHERE relative_path = ?`, ['g/parked.mp4']);

      const queued = await storage.markRetryableFailedPending(10, 3, new Date('2026-12-02T00:00:00.000Z'));

      expect(queued).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it('forgets the attempts when the analysis succeeds', async () => {
    const harness = await createHarness();
    try {
      const { databaseManager } = await import('../src/db/database.js');
      const driver = await databaseManager.getConnection();
      const storage: StorageModule = await import('../../plugins/ai-analysis/src/storage.js');

      const imageId = await insertVideo(driver, 'h/done.mp4', { aiStatus: 'failed' });
      await driver.execute(`UPDATE images SET ai_attempts = 2 WHERE id = ?`, [imageId]);

      await storage.saveAnalysis(imageId, 1_700_000_000_000, {
        summary: 'a summary',
        summaryEn: null,
        summaryEs: null,
        domains: [],
        tags: [],
        language: 'en',
        sentiment: 'neutral',
        transcript: '',
        detectedLanguage: 'en',
        model: 'test-model',
        usageTokens: 10
      });

      const row = await driver.queryOne<{ ai_attempts: number; ai_next_attempt_at: string | null }>(
        `SELECT ai_attempts, ai_next_attempt_at FROM images WHERE id = ?`,
        [imageId]
      );

      expect(Number(row?.ai_attempts)).toBe(0);
      expect(row?.ai_next_attempt_at).toBeNull();
    } finally {
      await harness.close();
    }
  });
});
