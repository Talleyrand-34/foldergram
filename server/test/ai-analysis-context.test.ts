import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDatabaseHarness, type DatabaseHarness } from './helpers/db-harness.js';

/**
 * The history of the analyses, and the context they were made with.
 *
 * A post is analysed more than once: the first time alone, the next times
 * with the context of everything that was analysed before it. The history has
 * to say how many times that happened, with which model, with which
 * parameters and with which context — and the context is retrieved once for
 * a whole pass, not once per post.
 */

type StorageModule = typeof import('../../plugins/ai-analysis/src/storage.js');
type ContextModule = typeof import('../../plugins/ai-analysis/src/context.js');

describe.sequential('the analysis history and its context', () => {
  let harness: DatabaseHarness;
  let storage: StorageModule;
  let context: ContextModule;
  let driver: {
    execute(sql: string, params?: unknown[]): Promise<unknown>;
    queryOne<T>(sql: string, params?: unknown[]): Promise<T | undefined>;
  };

  beforeAll(async () => {
    harness = await createDatabaseHarness();
    storage = await import('../../plugins/ai-analysis/src/storage.js');
    context = await import('../../plugins/ai-analysis/src/context.js');

    const { databaseManager } = await import('../src/db/database.js');
    driver = await databaseManager.getConnection();

    await driver.execute(
      `INSERT INTO folders (slug, name, folder_path, role, updated_at)
       VALUES ('history', 'History', '/gallery/history', 'normal', CURRENT_TIMESTAMP)`
    );
    await driver.execute(
      `INSERT INTO ai_domain_nodes (domain, video_count, folder_count, languages)
       VALUES ('arts/music', 3, 1, 'en,es')`
    );
    await driver.execute(
      `INSERT INTO ai_domain_nodes (domain, video_count, folder_count, languages)
       VALUES ('comedy/memes', 1, 1, 'en')`
    );
    await driver.execute(
      `INSERT INTO ai_folder_rollup (folder_id, summary, top_domains, language, video_count, analyzed_count)
       VALUES (1, 'A folder of music videos', 'arts/music', 'en', 4, 3)`
    );
  });

  afterAll(async () => {
    await harness.close();
  });

  async function insertVideo(relativePath: string, aiStatus: string | null): Promise<number> {
    await driver.execute(
      `INSERT INTO images (
         folder_id, filename, extension, relative_path, absolute_path, file_size, width, height,
         media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
         thumbnail_path, preview_path, ai_status
       ) VALUES (1, ?, 'mp4', ?, ?, 1024, 1920, 1080, 'video', 'video/mp4', ?, 1700000000000,
                 '2026-01-01T00:00:00.000Z', 1700000000000, ?, ?, ?)`,
      [
        relativePath,
        relativePath,
        `/gallery/${relativePath}`,
        `fingerprint-${relativePath}`,
        `thumbnails/${relativePath}.jpg`,
        `previews/${relativePath}.jpg`,
        aiStatus
      ]
    );

    const row = await driver.queryOne<{ id: number }>(
      `SELECT id FROM images WHERE relative_path = ?`,
      [relativePath]
    );
    return Number(row?.id ?? 0);
  }

  it('retrieves the context once and keeps it', async () => {
    const retrieved = await storage.captureAnalysisContext();

    expect(retrieved.domains.map((domain) => domain.name)).toContain('arts/music');
    expect(retrieved.languages).toContain('en');
    expect(retrieved.folders).toHaveLength(1);
    expect(retrieved.folders[0]?.summary).toBe('A folder of music videos');

    const snapshot = await storage.storeContextSnapshot(retrieved);

    expect(snapshot.id).toBeGreaterThan(0);
    expect(snapshot.domainCount).toBe(2);
    expect(snapshot.contentHash).toBe(context.hashContext(retrieved));

    // The same context is only kept once.
    const again = await storage.storeContextSnapshot(retrieved);
    expect(again.id).toBe(snapshot.id);
  });

  it('names the context the next analyses use', async () => {
    const retrieved = await storage.captureAnalysisContext();
    const snapshot = await storage.storeContextSnapshot(retrieved);
    await storage.setActiveContext(snapshot.id);

    const active = await storage.readActiveContext();
    expect(active?.id).toBe(snapshot.id);

    const resolved = await storage.resolveAnalysisContext();
    expect(resolved.snapshotId).toBe(snapshot.id);
    expect(resolved.contentHash).toBe(snapshot.contentHash);
    // The context of the pass is the one the analysis is made with.
    expect(resolved.context.domains.map((domain) => domain.name)).toContain('arts/music');

    await storage.setActiveContext(null);
    expect(await storage.readActiveContext()).toBeNull();
  });

  it('keeps every analysis of a post, and counts them', async () => {
    const imageId = await insertVideo('history/one.mp4', 'ok');

    expect(await storage.countAnalysisRuns(imageId)).toBe(0);

    const first = await storage.recordAnalysisRun({
      imageId,
      folderId: 1,
      providerId: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      status: 'ok',
      parameters: { pipeline: { frameCount: 3 } },
      contextId: null,
      contextHash: 'abc',
      summary: 'The first analysis',
      domains: ['arts/music'],
      tags: ['music'],
      language: 'en',
      sentiment: 'positive',
      transcript: 'hello',
      durationMs: 1000,
      inputTokens: 10,
      outputTokens: 5,
      errorKind: null,
      errorMessage: null
    });
    expect(first).toBe(1);

    const second = await storage.recordAnalysisRun({
      imageId,
      folderId: 1,
      providerId: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      status: 'ok',
      parameters: { pipeline: { frameCount: 6 } },
      contextId: null,
      contextHash: 'def',
      summary: 'The second analysis',
      domains: ['arts/music', 'comedy/memes'],
      tags: ['music', 'memes'],
      language: 'en',
      sentiment: 'positive',
      transcript: 'hello again',
      durationMs: 1200,
      inputTokens: 20,
      outputTokens: 8,
      errorKind: null,
      errorMessage: null
    });
    expect(second).toBe(2);

    // The history grows: every analysis is kept, in order.
    expect(await storage.countAnalysisRuns(imageId)).toBe(2);

    const runs = await storage.listAnalysisRuns(imageId);
    expect(runs).toHaveLength(2);
    expect(runs[0]?.runNumber).toBe(1);
    expect(runs[0]?.summary).toBe('The first analysis');
    expect(runs[1]?.runNumber).toBe(2);
    expect(runs[1]?.summary).toBe('The second analysis');

    // With which model, with which parameters and with which context.
    expect(runs[1]?.model).toBe('MiniMax-M3.1-Flash');
    expect(runs[1]?.providerId).toBe('minimax');
    expect(JSON.parse(runs[1]?.parameters ?? '{}')).toEqual({ pipeline: { frameCount: 6 } });
    expect(runs[1]?.contextHash).toBe('def');
  });

  it('queues the analysed posts again without losing the history', async () => {
    const imageId = await insertVideo('history/two.mp4', 'ok');

    await storage.recordAnalysisRun({
      imageId,
      folderId: 1,
      providerId: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      status: 'ok',
      parameters: {},
      contextId: null,
      contextHash: 'abc',
      summary: 'What it knew before',
      domains: ['arts/music'],
      tags: [],
      language: 'en',
      sentiment: 'neutral',
      transcript: null,
      durationMs: 10,
      inputTokens: 1,
      outputTokens: 1,
      errorKind: null,
      errorMessage: null
    });

    const marked = await storage.markAnalysedAsPending({ folderId: 1 });
    expect(marked).toBeGreaterThanOrEqual(1);

    // The post is back in the queue...
    const row = await driver.queryOne<{ ai_status: string }>(
      `SELECT ai_status FROM images WHERE id = ?`,
      [imageId]
    );
    expect(row?.ai_status).toBe('pending');

    // ...and what it knew is still there.
    const runs = await storage.listAnalysisRuns(imageId);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.summary).toBe('What it knew before');
  });

  it('hashes the same knowledge the same way', () => {
    const one = {
      capturedAt: '2026-01-01T00:00:00.000Z',
      domains: [
        { name: 'a', videoCount: 1, folderCount: 1, languages: ['en'] },
        { name: 'b', videoCount: 2, folderCount: 1, languages: [] }
      ],
      edges: [],
      languages: ['en'],
      folders: [],
      analysedCount: 3,
      pendingCount: 1
    };
    const other = { ...one, domains: [...one.domains].reverse() };

    // The order the rows came in cannot change the hash.
    expect(context.hashContext(one)).toBe(context.hashContext(other));
    expect(context.hashContext(one)).not.toBe(
      context.hashContext({ ...one, analysedCount: 4 })
    );
  });

  it('builds the context the model sees', () => {
    const text = context.buildContextPrompt(
      {
        capturedAt: '2026-01-01T00:00:00.000Z',
        domains: [{ name: 'arts/music', videoCount: 3, folderCount: 1, languages: ['en'] }],
        edges: [],
        languages: ['en', 'es'],
        folders: [
          {
            folderId: 1,
            name: 'History',
            summary: 'A folder of music videos',
            topDomains: ['arts/music'],
            language: 'en',
            videoCount: 4,
            analyzedCount: 3
          }
        ],
        analysedCount: 3,
        pendingCount: 1
      },
      { folderId: 1 }
    );

    expect(text).toContain('arts/music');
    expect(text).toContain('en, es');
    expect(text).toContain('A folder of music videos');
    expect(text).toContain('3 posts');
  });
});

describe.sequential('the re-analysis waits, and needs a library that is known', () => {
  let harness: DatabaseHarness;
  let storage: StorageModule;
  let driver: {
    execute(sql: string, params?: unknown[]): Promise<unknown>;
    queryOne<T>(sql: string, params?: unknown[]): Promise<T | undefined>;
  };

  beforeAll(async () => {
    harness = await createDatabaseHarness();
    storage = await import('../../plugins/ai-analysis/src/storage.js');

    const { databaseManager } = await import('../src/db/database.js');
    driver = await databaseManager.getConnection();

    await driver.execute(
      `INSERT INTO folders (slug, name, folder_path, role, updated_at)
       VALUES ('pass', 'Pass', '/gallery/pass', 'normal', CURRENT_TIMESTAMP)`
    );
  });

  afterAll(async () => {
    await harness.close();
  });

  async function insertVideo(relativePath: string, aiStatus: string | null): Promise<number> {
    await driver.execute(
      `INSERT INTO images (
         folder_id, filename, extension, relative_path, absolute_path, file_size, width, height,
         media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
         thumbnail_path, preview_path, ai_status
       ) VALUES (1, ?, 'mp4', ?, ?, 1024, 1920, 1080, 'video', 'video/mp4', ?, 1700000000000,
                 '2026-01-01T00:00:00.000Z', 1700000000000, ?, ?, ?)`,
      [
        relativePath,
        relativePath,
        `/gallery/${relativePath}`,
        `fingerprint-${relativePath}`,
        `thumbnails/${relativePath}.jpg`,
        `previews/${relativePath}.jpg`,
        aiStatus
      ]
    );

    const row = await driver.queryOne<{ id: number }>(
      `SELECT id FROM images WHERE relative_path = ?`,
      [relativePath]
    );
    return Number(row?.id ?? 0);
  }

  it('is not ready while posts are waiting or have failed', async () => {
    await insertVideo('pass/pending.mp4', 'pending');
    await insertVideo('pass/failed.mp4', 'failed');

    const readiness = await storage.getContextReadiness({ canonicalizerEnabled: true });

    expect(readiness.ready).toBe(false);
    const blocking = readiness.checks.filter((check) => check.blocking && !check.ok);
    expect(blocking.map((check) => check.name).sort()).toEqual(['backlog', 'failures']);
  });

  it('is not ready while an alias waits for a decision', async () => {
    await driver.execute(
      `UPDATE images SET ai_status = 'ok' WHERE relative_path IN ('pass/pending.mp4', 'pass/failed.mp4')`
    );
    await driver.execute(
      `INSERT INTO ai_synonym_pending (canonical_domain, proposed_alias, status)
       VALUES ('arts/music', 'music/reggaeton', 'pending')`
    );

    const readiness = await storage.getContextReadiness({ canonicalizerEnabled: true });

    expect(readiness.ready).toBe(false);
    expect(readiness.checks.find((check) => check.name === 'synonyms')?.ok).toBe(false);
  });

  it('is not ready without the canonicalizer', async () => {
    await driver.execute(`DELETE FROM ai_synonym_pending`);

    const readiness = await storage.getContextReadiness({ canonicalizerEnabled: false });

    expect(readiness.ready).toBe(false);
    expect(readiness.checks.find((check) => check.name === 'canonicalizer')?.ok).toBe(false);
  });

  it('is ready when the library is known', async () => {
    const readiness = await storage.getContextReadiness({ canonicalizerEnabled: true });

    expect(readiness.ready).toBe(true);
  });

  it('queues the analysed posts without touching what they know', async () => {
    const analysed = await insertVideo('pass/done.mp4', 'ok');

    const queued = await storage.queueAnalysedForReanalysis({ contextId: null });
    expect(queued).toBeGreaterThanOrEqual(1);
    expect(await storage.countReanalysisQueued()).toBeGreaterThanOrEqual(1);

    // The post keeps its analysis: it is not put back into the normal queue.
    const row = await driver.queryOne<{ ai_status: string }>(
      `SELECT ai_status FROM images WHERE id = ?`,
      [analysed]
    );
    expect(row?.ai_status).toBe('ok');
  });

  it('takes the fresh posts first, and the re-analysis only after', async () => {
    const fresh = await insertVideo('pass/fresh.mp4', 'pending');
    const queuedBefore = await storage.countReanalysisQueued();

    // The fresh post is taken before the one that waits for the re-analysis.
    const first = await storage.claimNextPending();
    expect(first?.imageId).toBe(fresh);
    expect(first?.contextId).toBeNull();

    // Nothing fresh is left: now the re-analysis is taken.
    const second = await storage.claimNextPending();
    expect(second).not.toBeNull();
    expect(second?.imageId).not.toBe(fresh);

    // And the post that was taken leaves the queue of the re-analysis.
    expect(await storage.countReanalysisQueued()).toBe(queuedBefore - 1);
  });
});
