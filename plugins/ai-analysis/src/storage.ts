/**
 * Storage for AI analysis results.
 *
 * The schema is owned by this plugin and lives in columns added by the
 * migration at server/db/migrations/{postgres,sqlite}/0011_ai_analysis.sql.
 *
 * Columns added to `images`:
 *   ai_status            TEXT   — pending | running | ok | failed | skipped
 *   ai_summary           TEXT   — one-line description
 *   ai_domains           TEXT   — JSON array of slash-notation domain paths
 *   ai_tags              TEXT   — JSON array of lowercase tags
 *   ai_language          TEXT   — ISO 639-1 or 'unknown'
 *   ai_sentiment         TEXT   — positive | negative | neutral | mixed | provocative | informative
 *   ai_transcript        TEXT   — full whisper transcript
 *   ai_model             TEXT   — model id used for the analysis
 *   ai_usage_tokens      INTEGER — total tokens used
 *   ai_error             TEXT   — last failure message, if any
 *   ai_analyzed_at       TEXT   — ISO timestamp of last successful analysis
 *   ai_analyzed_mtime_ms INTEGER — source mtime used; re-analyze when current mtime differs
 *
 * We use TEXT (JSON-encoded) for ai_domains/ai_tags instead of jsonb/text[] so
 * the same migration works on both SQLite (dev) and PostgreSQL (prod). The
 * query layer parses on the way in, and the storage layer stringifies on the
 * way out.
 */

import { databaseManager } from "../../../server/dist/db/database.js";
import type { IDbDriver } from "../../../server/dist/db/driver/types.js";
import { getCacheService } from "../../../server/dist/services/cache-service.js";
import { recordAiUsage } from "../../../server/dist/observability/telemetry.js";
import {
  hashContext,
  type AnalysisContext,
  type ContextSnapshot,
  type ContextSnapshotWithBody
} from "./context.js";

export type AiStatus = "pending" | "running" | "ok" | "failed" | "skipped";

export interface AiMetadata {
  summary: string;
  summaryEn: string | null;
  summaryEs: string | null;
  domains: string[];
  tags: string[];
  language: string;
  sentiment: string;
  transcript: string;
  detectedLanguage: string;
  model: string;
  usageTokens: number;
}

const COLUMNS =
  "ai_status, ai_summary, ai_summary_en, ai_summary_es, ai_domains, ai_tags, ai_language, ai_sentiment, ai_transcript, ai_model, ai_usage_tokens, ai_error, ai_analyzed_at, ai_analyzed_mtime_ms";

function getDb(): never {
  throw new Error("getDb() removed — use the cached driver via getDriver()");
}

/** Update AI metadata for a video. Called by the analyzer after a successful run. */
export async function saveAnalysis(
  imageId: number,
  sourceMtimeMs: number,
  data: AiMetadata,
): Promise<void> {
  const now = new Date().toISOString();
  const params: unknown[] = [
    "ok",
    data.summary,
    data.summaryEn,
    data.summaryEs,
    JSON.stringify(data.domains),
    JSON.stringify(data.tags),
    data.language,
    data.sentiment,
    data.transcript,
    data.model,
    data.usageTokens,
    null,
    now,
    Math.round(sourceMtimeMs),
    imageId,
  ];
  const sql = `UPDATE images SET ${COLUMNS.split(", ")
    .map((c) => `${c} = ?`)
    .join(", ")}, ai_attempts = 0, ai_next_attempt_at = NULL WHERE id = ?`;
  await run(sql, params);

  // The counts of the backlog just moved.
  await invalidateAnalysisBacklog();
}

/**
 * Persist the high-quality (re-analysis) result alongside the original.
 * The original 3-frame analysis is preserved; this writes into the *_hq
 * columns. Increments ai_reanalysis_count and updates ai_reanalyzed_at +
 * ai_frames_used. Does NOT touch the primary ai_summary / ai_domains /
 * ai_language columns — those still reflect the first analysis.
 */
export async function saveHighQualityReanalysis(
  imageId: number,
  sourceMtimeMs: number,
  data: AiMetadata,
  framesUsed: number,
): Promise<void> {
  const now = new Date().toISOString();
  await run(
    `UPDATE images
     SET ai_summary_hq = ?, ai_summary_hq_en = ?, ai_summary_hq_es = ?,
         ai_domains_hq = ?, ai_reanalyzed_at = ?, ai_frames_used = ?,
         ai_reanalysis_count = ai_reanalysis_count + 1
     WHERE id = ?`,
    [
      data.summary,
      data.summaryEn,
      data.summaryEs,
      JSON.stringify(data.domains),
      now,
      framesUsed,
      imageId,
    ],
  );
  await recordAnalysisEvent({
    eventType: 'completed',
    imageId,
    folderId: 0,
    language: data.language,
    domainCount: data.domains.length,
    timings: {
      durationMs: 0,
      frameExtractMs: 0,
      audioExtractMs: 0,
      whisperMs: 0,
      llmMs: 0,
      inputTokens: data.usageTokens,
      outputTokens: 0,
      model: data.model,
    },
    errorKind: null,
    errorMessage: null,
  });
}

/**
 * Update only the frame-quality fields (no summary/domain change). Called
 * when detection runs but HQ re-analysis isn't triggered (e.g. quality=high).
 */
export async function saveFrameQuality(
  imageId: number,
  quality: 'high' | 'medium' | 'low',
  similarity: number,
  framesUsed: number,
): Promise<void> {
  await run(
    `UPDATE images
     SET ai_frame_quality = ?, ai_frame_similarity = ?, ai_frames_used = ?
     WHERE id = ?`,
    [quality, similarity, framesUsed, imageId],
  );
}

/**
 * Mark a video as failed with an error message.
 *
 * The attempt bookkeeping comes with it: how many times the video has been
 * tried, and when it may be tried again. A failure that is not scheduled for
 * another attempt is a dead letter — nothing else would ever pick it up —
 * so the two always travel together.
 */
export async function markFailed(
  imageId: number,
  error: string,
  options: { attempts?: number | null; nextAttemptAt?: string | null } = {},
): Promise<void> {
  const attempts = Number.isFinite(options.attempts) ? Math.max(0, Math.floor(options.attempts as number)) : null;
  const nextAttemptAt = options.nextAttemptAt ?? null;
  await run(
    `UPDATE images SET ai_status = ?, ai_error = ?, ai_analyzed_at = ?,
       ai_attempts = COALESCE(?, ai_attempts), ai_next_attempt_at = ?
     WHERE id = ?`,
    ["failed", error.slice(0, 1000), new Date().toISOString(), attempts, nextAttemptAt, imageId],
  );

  // The counts of the backlog just moved.
  await invalidateAnalysisBacklog();
}

/**
 * Count one more attempt of a video and say how many it has had.
 *
 * The count is what the backoff is measured against, and what the maximum
 * number of attempts is compared with.
 */
export async function recordAttempt(imageId: number): Promise<number> {
  await run(`UPDATE images SET ai_attempts = ai_attempts + 1 WHERE id = ?`, [imageId]);
  const row = (await get(`SELECT ai_attempts FROM images WHERE id = ?`, [imageId])) as
    | { ai_attempts: number | null }
    | undefined;
  return Number(row?.ai_attempts ?? 1);
}

/** Mark a video as skipped (e.g. zero duration). */
export async function markSkipped(imageId: number, reason: string): Promise<void> {
  await run(
    `UPDATE images SET ai_status = ?, ai_error = ?, ai_analyzed_at = ? WHERE id = ?`,
    ["skipped", reason.slice(0, 500), new Date().toISOString(), imageId],
  );
}

/** Mark a video as pending (queued) — avoids re-queueing duplicates unless `force` is set. */
export async function markPendingIfFresh(
  imageId: number,
  sourceMtimeMs: number,
  options: { force?: boolean } = {},
): Promise<boolean> {
  // Atomically: only set pending if status is null/failed/skipped OR the source mtime changed.
  // We do it in two queries since we don't have a portable UPSERT-with-WHERE form.
  const existing = await get(
    `SELECT ai_status, ai_analyzed_mtime_ms FROM images WHERE id = ?`,
    [imageId],
  );
  if (!existing) return false;

  const status = (existing as { ai_status: string | null }).ai_status;
  const lastMtime = (existing as { ai_analyzed_mtime_ms: number | null }).ai_analyzed_mtime_ms ?? 0;

  if (!options.force && status === "ok" && Math.abs(lastMtime - Math.round(sourceMtimeMs)) < 1000) {
    return false; // already analyzed at this mtime; skip
  }
  if (status === "pending" || status === "running") {
    return false; // already queued
  }

  await run(
    `UPDATE images SET ai_status = ?, ai_error = NULL, ai_queued_at = ? WHERE id = ?`,
    ["pending", new Date().toISOString(), imageId],
  );
  return true;
}

/** Mark as running while the analyzer is in flight. */
export async function markRunning(imageId: number): Promise<void> {
  await run(`UPDATE images SET ai_status = ?, ai_error = NULL WHERE id = ?`, ["running", imageId]);
}

/**
 * Put an in-flight video back into the queue.
 *
 * Used when the analysis could not finish because of the *upstream* (rate
 * limit, expired key, unreachable gateway): the video itself is fine, so it
 * must go back to 'pending' instead of being burned as 'failed'. This is a
 * direct reset — markPendingIfFresh() refuses to move a 'running' row.
 */
export async function resetToPending(imageId: number): Promise<void> {
  await run(`UPDATE images SET ai_status = 'pending', ai_error = NULL, ai_queued_at = ? WHERE id = ?`,
    [new Date().toISOString(), imageId]);
}

/**
 * Error-text prefixes that mark a failure as caused by the upstream service
 * (expired key, DNS failure, gateway 5xx, rate limit) instead of by the video
 * itself.
 *
 * Since the upstream-fault fix an upstream error never reaches
 * ai_status='failed' at all, so these patterns only ever match rows written
 * by the old, destructive behaviour — exactly the rows worth retrying.
 */
const UPSTREAM_OPERATIONS = ["chat", "transcribe", "embed"];
const UPSTREAM_STATUSES = ["401", "402", "403", "404", "429", "5"];
const UPSTREAM_ERROR_PATTERNS = [
  "upstream unavailable:%",
  "fetch failed%",
  ...UPSTREAM_OPERATIONS.flatMap((op) => UPSTREAM_STATUSES.map((status) => `${op} ${status}%`)),
];

/**
 * Reclaim videos that a crash — or the old upstream-failure bug — left behind:
 *   - ai_status = 'running' → orphaned by a crash, never finished
 *   - ai_status = 'failed' with an upstream-caused ai_error → wrongly burned
 *
 * Two bounded UPDATE statements, no per-row loop, idempotent. Genuine
 * per-video failures (corrupt file, ffmpeg error, unparseable model output)
 * keep their 'failed' state and are never retried in a loop.
 *
 * `excludeImageIds` protects the video the worker is analysing right now.
 */
export async function reclaimStuckVideos(
  excludeImageIds: number[] = [],
): Promise<{ running: number; upstreamFailed: number }> {
  const excludeClause =
    excludeImageIds.length > 0
      ? ` AND id NOT IN (${excludeImageIds.map(() => "?").join(", ")})`
      : "";
  const running = await run(
    `UPDATE images SET ai_status = 'pending', ai_error = NULL, ai_queued_at = ?
     WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'running'${excludeClause}`,
    [new Date().toISOString(), ...excludeImageIds],
  );
  const upstreamFailed = await run(
    `UPDATE images SET ai_status = 'pending', ai_error = NULL, ai_queued_at = ?
     WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'failed'
       AND (${UPSTREAM_ERROR_PATTERNS.map(() => "ai_error LIKE ?").join(" OR ")})${excludeClause}`,
    [new Date().toISOString(), ...UPSTREAM_ERROR_PATTERNS, ...excludeImageIds],
  );
  const count = (result: unknown): number => {
    if (
      result &&
      typeof result === "object" &&
      "rowCount" in result &&
      typeof result.rowCount === "number"
    ) {
      return result.rowCount;
    }
    return 0;
  };
  return { running: count(running), upstreamFailed: count(upstreamFailed) };
}

/** Mark every video in a folder as pending. Returns the number of rows marked. */
export async function markAllPendingInFolder(
  folderId: number,
  options: { force?: boolean } = {},
): Promise<{ marked: number; alreadyAnalyzed: number; alreadyQueued: number }> {
  const rows = (await all(
    `SELECT id, mtime_ms, ai_status, ai_analyzed_mtime_ms FROM images
     WHERE folder_id = ? AND media_type = 'video' AND is_deleted = 0`,
    [folderId],
  )) as Array<{
    id: number;
    mtime_ms: number;
    ai_status: string | null;
    ai_analyzed_mtime_ms: number | null;
  }>;

  let marked = 0;
  let alreadyAnalyzed = 0;
  let alreadyQueued = 0;
  const idsToMark: number[] = [];

  for (const r of rows) {
    if (r.ai_status === "pending" || r.ai_status === "running") {
      alreadyQueued++;
      continue;
    }
    if (
      !options.force &&
      r.ai_status === "ok" &&
      Math.abs((r.ai_analyzed_mtime_ms ?? 0) - Math.round(r.mtime_ms)) < 1000
    ) {
      alreadyAnalyzed++;
      continue;
    }
    idsToMark.push(r.id);
  }

  if (idsToMark.length > 0) {
    // SQLite doesn't support tuple-in in placeholders the same way as Postgres,
    // but `IN (?, ?, ...)` works for both drivers via the standard query helper.
    const placeholders = idsToMark.map(() => "?").join(", ");
    const result = await run(
      `UPDATE images SET ai_status = 'pending', ai_error = NULL, ai_queued_at = ?
       WHERE id IN (${placeholders})`,
      [new Date().toISOString(), ...idsToMark],
    );
    // `run` returns a QueryResult-like object; rowCount is in different fields per driver.
    const resultAny = result as { rowsAffected?: number; rowCount?: number };
    marked = resultAny.rowsAffected ?? resultAny.rowCount ?? idsToMark.length;
  }

  return { marked, alreadyAnalyzed, alreadyQueued };
}

/** Per-video aggregated stats, summing across every recorded analysis attempt. */
export interface VideoStats {
  imageId: number;
  eventCount: number;
  completedCount: number;
  failedCount: number;
  firstAttemptAt: string | null;
  lastAttemptAt: string | null;
  totalDurationMs: number;
  avgDurationMs: number | null;
  fastestDurationMs: number | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  lastModel: string | null;
  lastError: string | null;
}

export async function getVideoStats(imageId: number): Promise<VideoStats | null> {
  const row = (await get(
    `SELECT
       COUNT(*) AS event_count,
       SUM(CASE WHEN event_type = 'completed' THEN 1 ELSE 0 END) AS completed,
       SUM(CASE WHEN event_type = 'failed'    THEN 1 ELSE 0 END) AS failed,
       MIN(created_at) AS first_at,
       MAX(created_at) AS last_at,
       SUM(COALESCE(duration_ms, 0))  AS total_dur,
       AVG(duration_ms)              AS avg_dur,
       MIN(duration_ms)              AS min_dur,
       SUM(COALESCE(input_tokens, 0))  AS total_in,
       SUM(COALESCE(output_tokens, 0)) AS total_out
     FROM ai_analysis_events
     WHERE image_id = ?`,
    [imageId],
  )) as {
    event_count: number | null;
    completed: number | null;
    failed: number | null;
    first_at: string | null;
    last_at: string | null;
    total_dur: number | null;
    avg_dur: number | null;
    min_dur: number | null;
    total_in: number | null;
    total_out: number | null;
  } | undefined;
  if (!row || !row.event_count) return null;

  const last = (await get(
    `SELECT model, error_message, error_kind
     FROM ai_analysis_events
     WHERE image_id = ?
     ORDER BY created_at DESC LIMIT 1`,
    [imageId],
  )) as { model: string | null; error_message: string | null; error_kind: string | null } | undefined;

  return {
    imageId,
    eventCount: row.event_count,
    completedCount: row.completed ?? 0,
    failedCount: row.failed ?? 0,
    firstAttemptAt: row.first_at,
    lastAttemptAt: row.last_at,
    totalDurationMs: row.total_dur ?? 0,
    avgDurationMs: row.avg_dur ? Math.round(row.avg_dur) : null,
    fastestDurationMs: row.min_dur,
    totalInputTokens: row.total_in ?? 0,
    totalOutputTokens: row.total_out ?? 0,
    lastModel: last?.model ?? null,
    lastError: last?.error_message ?? null,
  };
}

/* ──────────────────────────────────────────────────────────────────────── *
 * Per-folder rollup + domain knowledge graph.                              *
 * Updated each time a video finishes analysis: the rollup is recomputed    *
 * from the current images rows (single source of truth), and the domain   *
 * nodes + edges are bumped in place.                                       *
 * ──────────────────────────────────────────────────────────────────────── */

/** Persisted summary for one folder, computed from its analyzed videos. */
export interface FolderRollup {
  folderId: number;
  summary: string | null;
  topDomains: string[];
  language: string | null;
  videoCount: number;
  analyzedCount: number;
  updatedAt: string | null;
  /** Human-authored overrides. When present, the UI shows these instead of
   *  the AI-generated values above. */
  userSummary: string | null;
  userDomains: string[];
  userLanguage: string | null;
}

/** One domain in the knowledge graph. */
export interface DomainNode {
  domain: string;
  videoCount: number;
  folderCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Map of ISO code → count, parsed from the JSON 'languages' column. */
  languages: Record<string, number>;
}

/** Undirected co-occurrence edge between two domains. */
export interface DomainEdge {
  source: string;
  target: string;
  weight: number;
  updatedAt: string;
}

/**
 * Recompute the rollup for one folder from the current image rows. Called
 * after every successful analysis so the summary stays live. Safe to run
 * concurrently for different folders; per-folder serialization is up to the
 * caller if you want strict consistency.
 */
export async function recomputeFolderRollup(folderId: number): Promise<FolderRollup> {
  const rows = (await all(
    `SELECT ai_language, ai_domains, ai_summary
     FROM images
     WHERE folder_id = ? AND is_deleted = 0 AND media_type = 'video'`,
    [folderId],
  )) as Array<{
    ai_language: string | null;
    ai_domains: string | null;
    ai_summary: string | null;
  }>;

  const videoCount = rows.length;
  const analyzedRows = rows.filter((r) => r.ai_summary && r.ai_domains);
  const analyzedCount = analyzedRows.length;

  // Top domains = most-frequent slash-notation domain across all analyzed
  // videos in the folder. Counts are per-video, not per-tag — same domain in
  // 3 different videos → 3 points, even if one video has 2 of them.
  const domainCounts = new Map<string, number>();
  const langCounts = new Map<string, number>();
  for (const r of analyzedRows) {
    const domains = r.ai_domains ? safeParseStringArray(r.ai_domains) : [];
    for (const d of domains) domainCounts.set(d, (domainCounts.get(d) ?? 0) + 1);
    if (r.ai_language) langCounts.set(r.ai_language, (langCounts.get(r.ai_language) ?? 0) + 1);
  }

  const topDomains = Array.from(domainCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([d]) => d);

  // Pick the majority language among analyzed videos (tie → first seen).
  const dominantLanguage = Array.from(langCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([l]) => l)[0] ?? null;

  // Roll-up summary: stitch together one summary per top domain, deduped.
  const summaryParts: string[] = [];
  const seen = new Set<string>();
  for (const d of topDomains) {
    for (const r of analyzedRows) {
      const domains = r.ai_domains ? safeParseStringArray(r.ai_domains) : [];
      if (!domains.includes(d)) continue;
      const s = (r.ai_summary ?? "").trim();
      if (!s) continue;
      if (seen.has(s)) continue;
      seen.add(s);
      summaryParts.push(s);
      break;
    }
    if (summaryParts.length >= 4) break;
  }
  const summary = summaryParts.length > 0 ? summaryParts.join(" ") : null;

  const nowExpr = await nowLiteral();
  await run(
    `INSERT INTO ai_folder_rollup (folder_id, summary, top_domains, language, video_count, analyzed_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ${nowExpr})
     ON CONFLICT(folder_id) DO UPDATE SET
       summary = excluded.summary,
       top_domains = excluded.top_domains,
       language = excluded.language,
       video_count = excluded.video_count,
       analyzed_count = excluded.analyzed_count,
       updated_at = ${nowExpr}`,
    [
      folderId,
      summary,
      JSON.stringify(topDomains),
      dominantLanguage,
      videoCount,
      analyzedCount,
    ],
  );

  return {
    folderId,
    summary,
    topDomains,
    language: dominantLanguage,
    videoCount,
    analyzedCount,
    updatedAt: new Date().toISOString(),
    userSummary: null,
    userDomains: [],
    userLanguage: null,
  };
}

export async function getFolderRollup(folderId: number): Promise<FolderRollup | null> {
  const row = (await get(
    `SELECT folder_id, summary, top_domains, language, video_count, analyzed_count, updated_at,
            user_summary, user_domains, user_language
     FROM ai_folder_rollup WHERE folder_id = ?`,
    [folderId],
  )) as {
    folder_id: number;
    summary: string | null;
    top_domains: string | null;
    language: string | null;
    video_count: number;
    analyzed_count: number;
    updated_at: string | null;
    user_summary: string | null;
    user_domains: string | null;
    user_language: string | null;
  } | undefined;
  if (!row) return null;
  return {
    folderId: row.folder_id,
    summary: row.summary,
    topDomains: row.top_domains ? safeParseStringArray(row.top_domains) : [],
    language: row.language,
    videoCount: row.video_count,
    analyzedCount: row.analyzed_count,
    updatedAt: row.updated_at,
    userSummary: row.user_summary,
    userDomains: row.user_domains ? safeParseStringArray(row.user_domains) : [],
    userLanguage: row.user_language,
  };
}

/**
 * Persist a user-authored override of the folder rollup. Pass null for any
 * field you want to clear. The folder must already have a rollup row (i.e.
 * at least one video has been analyzed). Returns the updated rollup, or null
 * if the rollup doesn't exist yet.
 */
export async function updateFolderRollupOverride(
  folderId: number,
  override: {
    userSummary?: string | null;
    userDomains?: string[] | null;
    userLanguage?: string | null;
  },
): Promise<FolderRollup | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if ('userSummary' in override) {
    sets.push('user_summary = ?');
    params.push(override.userSummary ?? null);
  }
  if ('userDomains' in override) {
    sets.push('user_domains = ?');
    params.push(
      override.userDomains && override.userDomains.length > 0
        ? JSON.stringify(override.userDomains)
        : null,
    );
  }
  if ('userLanguage' in override) {
    sets.push('user_language = ?');
    params.push(override.userLanguage ?? null);
  }
  if (sets.length === 0) {
    return await getFolderRollup(folderId);
  }
  sets.push('updated_at = ' + (await nowLiteral()));
  params.push(folderId);
  await run(
    `UPDATE ai_folder_rollup SET ${sets.join(', ')} WHERE folder_id = ?`,
    params,
  );
  return await getFolderRollup(folderId);
}

/**
 * Bump the node counts and timestamps for each domain seen in a video.
 * Idempotent per (domain, video) pair? No — we want pure counters, so re-running
 * for the same video will double-count. Callers should call this exactly once per
 * successful analysis.
 */
export async function bumpDomainNodes(domains: string[], language: string | null): Promise<void> {
  if (domains.length === 0) return;
  const nowExpr = await nowLiteral();
  for (const d of domains) {
    await run(
      `INSERT INTO ai_domain_nodes (domain, video_count, folder_count, first_seen_at, last_seen_at, languages)
       VALUES (?, 1, 0, ${nowExpr}, ${nowExpr}, ?)
       ON CONFLICT(domain) DO UPDATE SET
         video_count = ai_domain_nodes.video_count + 1,
         last_seen_at = ${nowExpr},
         languages = ?`,
      [d, language ? JSON.stringify({ [language]: 1 }) : null, language ? JSON.stringify({ [language]: 1 }) : null],
    );
  }
}

/** Bump undirected co-occurrence edges for each (d1, d2) pair where d1 != d2. */
export async function bumpDomainEdges(domains: string[]): Promise<void> {
  if (domains.length < 2) return;
  for (let i = 0; i < domains.length; i++) {
    for (let j = i + 1; j < domains.length; j++) {
      const a = domains[i];
      const b = domains[j];
      // Canonical ordering so (a,b) and (b,a) hit the same row.
      const [source, target] = a < b ? [a, b] : [b, a];
      const nowExpr = await nowLiteral();
      await run(
        `INSERT INTO ai_domain_edges (source_domain, target_domain, weight, updated_at)
         VALUES (?, ?, 1, ${nowExpr})
         ON CONFLICT(source_domain, target_domain) DO UPDATE SET
           weight = ai_domain_edges.weight + 1,
           updated_at = ${nowExpr}`,
        [source, target],
      );
    }
  }
}

/** Aggregate folders-distinct for the set of videos that mention each domain. */
export async function recomputeFolderCounts(): Promise<void> {
  await run(
    `UPDATE ai_domain_nodes
     SET folder_count = (
       SELECT COUNT(DISTINCT images.folder_id)
       FROM images
       WHERE ai_domains IS NOT NULL AND ai_domains LIKE '%"' || ai_domain_nodes.domain || '"%'
     )`,
  );
}

export async function getTopDomains(limit = 50): Promise<DomainNode[]> {
  const rows = (await all(
    `SELECT domain, video_count, folder_count, first_seen_at, last_seen_at, languages, description
     FROM ai_domain_nodes
     ORDER BY video_count DESC, domain ASC
     LIMIT ?`,
    [limit],
  )) as Array<{
    domain: string;
    video_count: number;
    folder_count: number;
    first_seen_at: string;
    last_seen_at: string;
    languages: string | null;
    description: string | null;
  }>;
  return rows.map((r) => ({
    domain: r.domain,
    videoCount: r.video_count,
    folderCount: r.folder_count,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    languages: r.languages ? safeParseLanguages(r.languages) : {},
    description: r.description,
  }));
}

export async function getDomainEdges(domain: string, limit = 30): Promise<DomainEdge[]> {
  const rows = (await all(
    `SELECT source_domain, target_domain, weight, updated_at
     FROM ai_domain_edges
     WHERE source_domain = ? OR target_domain = ?
     ORDER BY weight DESC, source_domain ASC
     LIMIT ?`,
    [domain, domain, limit],
  )) as Array<{
    source_domain: string;
    target_domain: string;
    weight: number;
    updated_at: string;
  }>;
  return rows.map((r) => ({
    source: r.source_domain,
    target: r.target_domain,
    weight: r.weight,
    updatedAt: r.updated_at,
  }));
}

/** Distinct languages seen across analyzed videos, ordered by frequency. */
export async function getDistinctLanguages(limit = 50): Promise<string[]> {
  const rows = (await all(
    `SELECT ai_language AS language, COUNT(*) AS n
     FROM images
     WHERE media_type = 'video' AND is_deleted = 0
       AND ai_language IS NOT NULL AND ai_language <> ''
     GROUP BY ai_language
     ORDER BY n DESC, ai_language ASC
     LIMIT ?`,
    [limit],
  )) as Array<{ language: string; n: number }>;
  return rows.map((r) => r.language);
}

/**
 * Add a custom domain to the knowledge graph with zero counts. Used by
 * the Settings "Domain manager" for manual entries. No-op (returns false)
 * if the domain already exists or the name fails validation.
 */
export async function addDomainNode(domain: string): Promise<boolean> {
  const d = domain.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9/-]*$/.test(d)) return false;
  const nowExpr = await nowLiteral();
  await run(
    `INSERT INTO ai_domain_nodes (domain, video_count, folder_count, first_seen_at, last_seen_at, languages)
     VALUES (?, 0, 0, ${nowExpr}, ${nowExpr}, NULL)
     ON CONFLICT(domain) DO NOTHING`,
    [d],
  );
  return true;
}

/**
 * Rename a domain. Cascades to:
 *   - ai_domain_nodes: row renamed
 *   - ai_domain_edges: both source and target references renamed
 *   - images.ai_domains: every video that had the old name gets the new
 *     name in its JSON array
 *
 * The four statements are not wrapped in a transaction (the driver layer
 * doesn't expose begin/commit). For a manual admin action this is fine —
 * a partial rename is recoverable by re-running with the same args.
 */
export async function renameDomain(oldName: string, newName: string): Promise<boolean> {
  const oldD = oldName.trim().toLowerCase();
  const newD = newName.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9/-]*$/.test(newD)) return false;
  if (oldD === newD) return false;

  await run(`UPDATE ai_domain_nodes SET domain = ? WHERE domain = ?`, [newD, oldD]);
  await run(
    `UPDATE ai_domain_edges SET source_domain = ? WHERE source_domain = ?`,
    [newD, oldD],
  );
  await run(
    `UPDATE ai_domain_edges SET target_domain = ? WHERE target_domain = ?`,
    [newD, oldD],
  );
  // Rewrite the JSON array in every image that mentions the old name.
  // Plain text replace is portable (no jsonb_set in SQLite) and safe because
  // the match is a quoted JSON string token — it never collides with a
  // substring of another domain name.
  await run(
    `UPDATE images
     SET ai_domains = REPLACE(ai_domains, '"' || ? || '"', '"' || ? || '"')
     WHERE media_type = 'video' AND is_deleted = 0
       AND ai_domains LIKE '%"' || ? || '"%'`,
    [oldD, newD, oldD],
  );
  return true;
}

/**
 * Delete a domain. Cascades:
 *   - ai_domain_nodes: row removed
 *   - ai_domain_edges: edges referencing it (either side) removed
 *   - images.ai_domains: every video that had the name has it stripped
 *     from its JSON array (text replace; same portability caveat as rename)
 */
export async function deleteDomain(name: string): Promise<boolean> {
  const d = name.trim().toLowerCase();
  if (!d) return false;
  await run(`DELETE FROM ai_domain_nodes WHERE domain = ?`, [d]);
  await run(
    `DELETE FROM ai_domain_edges WHERE source_domain = ? OR target_domain = ?`,
    [d, d],
  );
  // Strip the domain from every video that mentioned it.
  await run(
    `UPDATE images
     SET ai_domains = REPLACE(ai_domains, '"' || ? || '"', '')
     WHERE media_type = 'video' AND is_deleted = 0
       AND ai_domains LIKE '%"' || ? || '"%'`,
    [d, d],
  );
  return true;
}

/** One folder row in the Settings folder-knowledge list. */
export interface FolderKnowledgeRow {
  folderId: number;
  folderSlug: string;
  folderName: string;
  folderPath: string;
  videoCount: number;
  analyzedCount: number;
  hasRollup: boolean;
  hasUserOverride: boolean;
  summary: string | null;
  topDomains: string[];
  language: string | null;
}

/**
 * List folders that have an AI rollup, with the per-folder counts and the
 * override flag. Bounded by `limit` to keep the response small; the UI can
 * paginate. Used by the Settings folder-knowledge section.
 */
export async function getFoldersWithRollup(
  limit = 200,
  offset = 0,
): Promise<FolderKnowledgeRow[]> {
  const rows = (await all(
    `SELECT
       folders.id            AS folder_id,
       folders.slug          AS folder_slug,
       folders.name          AS folder_name,
       folders.folder_path   AS folder_path,
       folders.video_count   AS video_count,
       (SELECT COUNT(*) FROM images
          WHERE images.folder_id = folders.id
            AND images.media_type = 'video'
            AND images.is_deleted = 0
            AND images.ai_status::text = 'ok') AS analyzed_count,
       CASE WHEN ai_folder_rollup.folder_id IS NULL THEN 0 ELSE 1 END AS has_rollup,
       CASE WHEN ai_folder_rollup.user_summary IS NULL
              AND (ai_folder_rollup.user_domains IS NULL OR ai_folder_rollup.user_domains = '')
              AND ai_folder_rollup.user_language IS NULL
            THEN 0 ELSE 1 END AS has_user_override,
       ai_folder_rollup.summary     AS summary,
       ai_folder_rollup.top_domains AS top_domains,
       ai_folder_rollup.language    AS language
     FROM folders
     LEFT JOIN ai_folder_rollup ON ai_folder_rollup.folder_id = folders.id
     WHERE folders.role::text = 'normal'
       AND ai_folder_rollup.folder_id IS NOT NULL
     ORDER BY ai_folder_rollup.updated_at DESC NULLS LAST,
              folders.name ASC
     LIMIT ? OFFSET ?`,
    [limit, offset],
  )) as Array<{
    folder_id: number;
    folder_slug: string;
    folder_name: string;
    folder_path: string;
    video_count: number;
    analyzed_count: number;
    has_rollup: number;
    has_user_override: number;
    summary: string | null;
    top_domains: string | null;
    language: string | null;
  }>;
  return rows.map((r) => ({
    folderId: r.folder_id,
    folderSlug: r.folder_slug,
    folderName: r.folder_name,
    folderPath: r.folder_path,
    videoCount: r.video_count,
    analyzedCount: r.analyzed_count,
    hasRollup: r.has_rollup === 1,
    hasUserOverride: r.has_user_override === 1,
    summary: r.summary,
    topDomains: r.top_domains ? safeParseStringArray(r.top_domains) : [],
    language: r.language,
  }));
}

/**
 * Persist a human-authored description for a domain. Pass null/empty to
 * clear it. The domain must exist (it was created by the analyzer or
 * manually via addDomainNode).
 */
export async function updateDomainDescription(
  domain: string,
  description: string | null,
): Promise<boolean> {
  const d = domain.trim().toLowerCase();
  if (!d) return false;
  await run(
    `UPDATE ai_domain_nodes SET description = ? WHERE domain = ?`,
    [description && description.trim() !== '' ? description.trim() : null, d],
  );
  return true;
}

/**
 * List distinct folder ids that have at least one video that hasn't been
 * analyzed yet (or that failed). Used by the auto-backfill on startup to
 * seed the queue without enqueueing already-done folders.
 */
export async function getDistinctFolderIdsWithPendingOrUnanalyzedVideos(): Promise<number[]> {
  const rows = (await all(
    `SELECT DISTINCT folder_id
     FROM images
     WHERE media_type = 'video' AND is_deleted = 0
       AND (ai_status IS NULL OR ai_status = 'failed')`,
  )) as Array<{ folder_id: number }>;
  return rows.map((r) => r.folder_id);
}

/**
 * Mark every unanalyzed video in a folder as pending, returning the
 * number of rows that transitioned into pending. Used by the worker's
 * auto-backfill to enqueue a whole folder without exposing the local
 * 'all' query helper.
 */
export async function markFolderUnanalyzedAsPending(folderId: number): Promise<number> {
  const r = (await run(
    `UPDATE images
     SET ai_status = 'pending', ai_error = NULL, ai_queued_at = ?
     WHERE folder_id = ?
       AND media_type = 'video' AND is_deleted = 0
       AND (ai_status IS NULL OR ai_status = 'failed')`,
    [new Date().toISOString(), folderId],
  )) as { rowCount?: number; rowsAffected?: number };
  return r.rowCount ?? r.rowsAffected ?? 0;
}

/**
 * What is still waiting to be analysed.
 *
 * This is the number the whole fix turns on. The queue depth says what the
 * worker is about to do; the backlog says what it is *not* going to do
 * unless something puts it in the queue — the videos nobody has analysed
 * yet, the failures that are waiting for their retry, and the ones that ran
 * out of attempts.
 */
export interface AnalysisBacklog {
  /** Every video of the library that is not deleted. */
  total: number;
  /** Videos nobody has analysed yet. */
  unanalysed: number;
  /** Videos waiting in the queue. */
  pending: number;
  /** Videos being analysed right now. */
  running: number;
  /** Videos analysed successfully. */
  ok: number;
  /** Videos the analysis deliberately skipped. */
  skipped: number;
  /** Every failed video, parked or not. */
  failed: number;
  /** Failed videos that will be tried again on their own. */
  retryableFailed: number;
  /** Failed videos that ran out of attempts and wait for a human. */
  parkedFailed: number;
  /** When the oldest video nobody has analysed was indexed. */
  oldestUnanalysedAt: string | null;
}

/**
 * The backlog, read from the database.
 *
 * The counts come from one grouped query over the library, so they are not
 * free — the caller that asks on every poll uses the cached version below.
 */
export async function getAnalysisBacklog(
  options: { maxAttempts?: number; now?: Date } = {},
): Promise<AnalysisBacklog> {
  const maxAttempts = Number.isFinite(options.maxAttempts)
    ? Math.max(0, Math.floor(options.maxAttempts as number))
    : 0;
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();

  const rows = (await all(
    `SELECT ai_status, COUNT(*) as n FROM images
     WHERE media_type = 'video' AND is_deleted = 0
     GROUP BY ai_status`,
  )) as Array<{ ai_status: string | null; n: number }>;

  const byStatus = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    const key = row.ai_status ?? "unanalyzed";
    byStatus.set(key, Number(row.n));
    total += Number(row.n);
  }

  // The failed videos are split by whether they will be tried again: the
  // ones whose backoff has elapsed and that still have attempts left, and
  // the ones that are parked.
  const failedRows = (await all(
    `SELECT ai_attempts, ai_next_attempt_at FROM images
     WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'failed'`,
  )) as Array<{ ai_attempts: number | null; ai_next_attempt_at: string | null }>;

  let retryableFailed = 0;
  let parkedFailed = 0;
  for (const row of failedRows) {
    const attempts = Number(row.ai_attempts ?? 0);
    const nextAt = row.ai_next_attempt_at;
    const due = nextAt === null || nextAt <= nowIso;
    if (attempts < maxAttempts && due) {
      retryableFailed += 1;
    } else {
      parkedFailed += 1;
    }
  }

  const oldest = (await get(
    `SELECT MIN(created_at) as oldest FROM images
     WHERE media_type = 'video' AND is_deleted = 0 AND ai_status IS NULL`,
  )) as { oldest: string | null } | undefined;

  return {
    total,
    unanalysed: byStatus.get("unanalyzed") ?? 0,
    pending: byStatus.get("pending") ?? 0,
    running: byStatus.get("running") ?? 0,
    ok: byStatus.get("ok") ?? 0,
    skipped: byStatus.get("skipped") ?? 0,
    failed: byStatus.get("failed") ?? 0,
    retryableFailed,
    parkedFailed,
    oldestUnanalysedAt: oldest?.oldest ?? null
  };
}

/**
 * Put the videos nobody has analysed into the queue.
 *
 * Bounded: the sweep works the backlog off at a steady rate instead of
 * turning it into a spike. The ids are read first and then written, so the
 * statement works the same on both dialects.
 */
export async function markUnanalysedPending(limit: number): Promise<number> {
  if (limit <= 0) return 0;

  const ids = (await all(
    `SELECT id FROM images
     WHERE media_type = 'video' AND is_deleted = 0 AND ai_status IS NULL
     ORDER BY id ASC
     LIMIT ?`,
    [Math.floor(limit)],
  )) as Array<{ id: number }>;

  if (ids.length === 0) return 0;

  const placeholders = ids.map(() => "?").join(", ");
  const result = (await run(
    `UPDATE images SET ai_status = 'pending', ai_error = NULL, ai_queued_at = ?
     WHERE id IN (${placeholders})`,
    [new Date().toISOString(), ...ids.map((row) => row.id)],
  )) as { rowCount?: number; rowsAffected?: number };

  await invalidateAnalysisBacklog();

  return result.rowCount ?? result.rowsAffected ?? ids.length;
}

/**
 * Put the failed videos whose retry is due back into the queue.
 *
 * A failure is only retried when its backoff has elapsed and it still has
 * attempts left: the rest are parked, and a parked video waits for a human.
 */
export async function markRetryableFailedPending(
  limit: number,
  maxAttempts: number,
  now: Date = new Date(),
): Promise<number> {
  if (limit <= 0) return 0;

  const nowIso = now.toISOString();
  const ids = (await all(
    `SELECT id FROM images
     WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'failed'
       AND ai_attempts < ?
       AND (ai_next_attempt_at IS NULL OR ai_next_attempt_at <= ?)
     ORDER BY id ASC
     LIMIT ?`,
    [Math.max(0, Math.floor(maxAttempts)), nowIso, Math.floor(limit)],
  )) as Array<{ id: number }>;

  if (ids.length === 0) return 0;

  const placeholders = ids.map(() => "?").join(", ");
  const result = (await run(
    `UPDATE images SET ai_status = 'pending', ai_error = NULL, ai_queued_at = ?
     WHERE id IN (${placeholders})`,
    [new Date().toISOString(), ...ids.map((row) => row.id)],
  )) as { rowCount?: number; rowsAffected?: number };

  await invalidateAnalysisBacklog();

  return result.rowCount ?? result.rowsAffected ?? ids.length;
}

/**
 * How many folders hold videos that still need an analysis.
 *
 * The number is what the backfill reports, and it is the size of the work
 * the backfill is about to do.
 */
export async function countFoldersNeedingAnalysis(): Promise<number> {
  const row = (await get(
    `SELECT COUNT(DISTINCT folder_id) as n FROM images
     WHERE media_type = 'video' AND is_deleted = 0
       AND (ai_status IS NULL OR ai_status = 'failed')`,
  )) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** How long the backlog is kept before it is read again. */
const BACKLOG_CACHE_TTL_MS = 30_000;

/**
 * The backlog, kept for a while.
 *
 * The browser polls the status every ten seconds and the worker asks for it
 * on every tick: the counts are a scan over the whole library, so they are
 * kept rather than read again and again.
 */
export async function getCachedAnalysisBacklog(
  options: { maxAttempts?: number } = {},
): Promise<AnalysisBacklog> {
  const maxAttempts = Number.isFinite(options.maxAttempts)
    ? Math.max(0, Math.floor(options.maxAttempts as number))
    : 0;

  return getCacheService().getOrLoad(
    `ai:backlog:${maxAttempts}`,
    BACKLOG_CACHE_TTL_MS,
    async () => getAnalysisBacklog({ maxAttempts })
  );
}

/**
 * Forgets the backlog, so the next reader sees the new numbers at once.
 *
 * Called when the queue changes in a way the numbers cannot know about.
 */
export async function invalidateAnalysisBacklog(): Promise<void> {
  await getCacheService().invalidatePrefix('ai:backlog');
}

/** Lightweight video row used by the Domain Knowledge modal. */
export interface DomainVideoRow {
  id: number;
  filename: string;
  relativePath: string;
  folderName: string;
  folderSlug: string;
  aiSummary: string | null;
  aiLanguage: string | null;
}

/**
 * List videos that mention a given domain in their ai_domains array.
 * Bounded by `limit`. Used by the Domain Knowledge modal in Settings so
 * the admin can see what the analyzer has been tagging with this label.
 */
export async function getVideosForDomain(
  domain: string,
  limit = 50,
): Promise<DomainVideoRow[]> {
  const d = domain.trim().toLowerCase();
  if (!d) return [];
  const rows = (await all(
    `SELECT
       images.id            AS id,
       images.filename      AS filename,
       images.relative_path AS relative_path,
       folders.name         AS folder_name,
       folders.slug         AS folder_slug,
       images.ai_summary     AS ai_summary,
       images.ai_language    AS ai_language
     FROM images
     INNER JOIN folders ON folders.id = images.folder_id
     WHERE images.media_type = 'video'
       AND images.is_deleted = 0
       AND images.ai_domains LIKE '%"' || ? || '"%'
     ORDER BY images.ai_analyzed_at DESC NULLS LAST, images.id DESC
     LIMIT ?`,
    [d, limit],
  )) as Array<{
    id: number;
    filename: string;
    relative_path: string;
    folder_name: string;
    folder_slug: string;
    ai_summary: string | null;
    ai_language: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    relativePath: r.relative_path,
    folderName: r.folder_name,
    folderSlug: r.folder_slug,
    aiSummary: r.ai_summary,
    aiLanguage: r.ai_language,
  }));
}

function safeParseLanguages(raw: string): Record<string, number> {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Set the post's `caption` (the user-visible description) to `text`, but
 * only if it's currently null/empty. User-edited captions are never
 * overwritten — the analyzer can fill in blanks but must not clobber
 * manual edits. Returns whether the update actually happened.
 */
export async function updateCaptionIfNull(
  imageId: number,
  text: string,
): Promise<boolean> {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const result = await run(
    `UPDATE images SET caption = ?
     WHERE id = ? AND (caption IS NULL OR TRIM(caption) = '')`,
    [trimmed, imageId],
  );
  const resultAny = result as { rowsAffected?: number; rowCount?: number };
  const n = resultAny.rowsAffected ?? resultAny.rowCount ?? 0;
  return n > 0;
}

/** Fetch the AI status of one image. Returns null if the row doesn't exist or isn't a video. */
export async function getImageAiStatus(
  imageId: number,
): Promise<{ status: AiStatus; analyzedAt: string | null } | null> {
  const row = (await get(
    `SELECT ai_status, ai_analyzed_at FROM images WHERE id = ? AND is_deleted = 0 AND media_type = 'video'`,
    [imageId],
  )) as { ai_status: AiStatus | null; ai_analyzed_at: string | null } | undefined;
  if (!row) return null;
  // 'skipped' is also a non-terminal state for the user; the button only
  // cares about the four meaningful ones: pending / running / ok / failed.
  // Normalize to 'ok' is wrong (skipped != ok); instead expose the raw value
  // and let the UI decide.
  return {
    status: row.ai_status ?? "skipped",
    analyzedAt: row.ai_analyzed_at,
  };
}

export interface SearchHit {
  id: number;
  filename: string;
  relativePath: string;
  summary: string | null;
  domains: string[];
  tags: string[];
  language: string | null;
  transcript: string | null;
  status: string;
}

export interface SearchOptions {
  query?: string;
  domain?: string;
  tag?: string;
  language?: string;
  limit?: number;
}

/**
 * Search analyzed videos.
 *
 * The query strategy depends on what's supplied:
 *   - domain: WHERE ai_domains LIKE '%"<domain>"%' (substring match on JSON)
 *   - tag:    WHERE ai_tags LIKE '%"<tag>"%'
 *   - query:  WHERE ai_summary LIKE %q% OR ai_transcript LIKE %q%
 *   - language: WHERE ai_language = ?
 *   - all of the above can be combined
 *
 * In a real Postgres deployment we'd add GIN indexes on the JSON columns and
 * use `jsonb_path_ops`. For the prototype we accept LIKE scans over a small N.
 */
export async function searchVideos(opts: SearchOptions): Promise<SearchHit[]> {
  const conds: string[] = ["ai_status = 'ok'", "media_type = 'video'", "is_deleted = 0"];
  const params: unknown[] = [];

  if (opts.domain) {
    conds.push(`ai_domains LIKE ?`);
    params.push(`%"${escapeLike(opts.domain)}"%`);
  }
  if (opts.tag) {
    conds.push(`ai_tags LIKE ?`);
    params.push(`%"${escapeLike(opts.tag.toLowerCase())}"%`);
  }
  if (opts.language) {
    conds.push(`ai_language = ?`);
    params.push(opts.language);
  }
  if (opts.query) {
    conds.push(`(ai_summary LIKE ? OR ai_transcript LIKE ?)`);
    const wildcard = `%${escapeLike(opts.query)}%`;
    params.push(wildcard, wildcard);
  }

  const limit = Math.min(opts.limit ?? 50, 200);
  const sql = `SELECT id, filename, relative_path, ai_summary, ai_summary_en, ai_summary_es, ai_domains, ai_tags, ai_language, ai_transcript, ai_status
               FROM images
               WHERE ${conds.join(" AND ")}
               ORDER BY ai_analyzed_at DESC NULLS LAST
               LIMIT ?`;
  // SQLite uses ? for params; NULLS LAST is Postgres-only. We strip it on SQLite.
  const finalSql = sql.replace(" NULLS LAST", "");
  params.push(limit);

  const rows = (await all(finalSql, params)) as Array<{
    id: number;
    filename: string;
    relative_path: string;
    ai_summary: string | null;
    ai_summary_en: string | null;
    ai_summary_es: string | null;
    ai_domains: string | null;
    ai_tags: string | null;
    ai_language: string | null;
    ai_transcript: string | null;
    ai_status: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    relativePath: r.relative_path,
    summary: r.ai_summary,
    summaryEn: r.ai_summary_en,
    summaryEs: r.ai_summary_es,
    domains: r.ai_domains ? safeParseStringArray(r.ai_domains) : [],
    tags: r.ai_tags ? safeParseStringArray(r.ai_tags) : [],
    language: r.ai_language,
    transcript: r.ai_transcript,
    status: r.ai_status,
  }));
}

export interface StatusSummary {
  totalVideos: number;
  byStatus: Record<string, number>;
  oldestPendingAt: string | null;
}

/**
 * How long the summary of the queue is kept.
 *
 * The summary is read after every video the worker finishes and by the
 * browser while it watches the progress. Neither needs a number that is
 * exact to the second — and the number costs a scan of the whole video
 * table. So it is kept for a while and only then computed again.
 */
const STATUS_SUMMARY_TTL_MS = 15_000;

/** The key the summary is kept under. */
const STATUS_SUMMARY_KEY = "ai:status-summary";

async function loadStatusSummary(): Promise<StatusSummary> {
  const rows = (await all(
    `SELECT ai_status, COUNT(*) as n FROM images WHERE media_type = 'video' AND is_deleted = 0 GROUP BY ai_status`,
  )) as Array<{ ai_status: string | null; n: number }>;
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    const k = r.ai_status ?? "unanalyzed";
    byStatus[k] = r.n;
    total += r.n;
  }
  const oldest = (await get(
    `SELECT MIN(ai_queued_at) as oldest FROM images WHERE ai_status = 'pending'`,
  )) as { oldest: string | null } | undefined;
  return { totalVideos: total, byStatus, oldestPendingAt: oldest?.oldest ?? null };
}

/**
 * How far the queue has come.
 *
 * The answer is kept for a while: the worker asks for it on every tick, and
 * the browser asks for it while it watches the progress. Both are happy with
 * a number that is a few seconds old.
 */
export async function getStatusSummary(): Promise<StatusSummary> {
  return getCacheService().getOrLoad(STATUS_SUMMARY_KEY, STATUS_SUMMARY_TTL_MS, loadStatusSummary);
}

/**
 * Forgets the summary of the queue.
 *
 * Called when the queue changes in a way the summary cannot know about, so
 * the next reader sees the new numbers at once.
 */
export async function invalidateStatusSummary(): Promise<void> {
  await getCacheService().invalidate(STATUS_SUMMARY_KEY);
}

/**
 * How many videos are waiting to be analyzed.
 *
 * This is the real backlog: the in-memory queue of the worker is only a
 * fast path for the videos that were just indexed.
 *
 * The number is kept for a while, because the worker reads it on every tick
 * and a backlog that is a few seconds old is still a backlog.
 */
export async function countPendingAnalyses(): Promise<number> {
  return getCacheService().getOrLoad('ai:pending-count', 30_000, async () => {
    const row = (await get(
      `SELECT COUNT(*) as n FROM images
       WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'pending'`,
    )) as { n: number } | undefined;

    return Number(row?.n ?? 0);
  });
}

/**
 * One reading of one window of a provider's plan.
 *
 * The readings are kept so the rate the plan is being spent at survives a
 * restart: without them the projection is gone until the plan has lost
 * enough whole percentages for the rate to mean anything.
 */
export interface PlanReading {
  /** The provider the plan belongs to. */
  providerId: string;
  /** Which window: the plan's interval, or its week. */
  windowKind: string;
  /** When the window started, in epoch milliseconds. */
  windowStart: number;
  /** When the window ends, in epoch milliseconds. */
  windowEnd: number;
  /** How much of the window was left, as a percentage. */
  remainingPercent: number;
  /** When the reading was taken, in epoch milliseconds. */
  readAt: number;
}

/** Keeps one reading of one window. */
export async function recordPlanReading(reading: PlanReading): Promise<void> {
  await run(
    `INSERT INTO ai_plan_readings
       (provider_id, window_kind, window_start, window_end, remaining_percent, read_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      reading.providerId,
      reading.windowKind,
      reading.windowStart,
      reading.windowEnd,
      reading.remainingPercent,
      reading.readAt
    ]
  );
}

/**
 * Forgets the readings that are older than a moment.
 *
 * The readings are only useful to measure a rate over a stretch of a
 * window, and the plan's longest window is a week. Anything older than
 * that belongs to a window that has rolled over.
 */
export async function prunePlanReadings(beforeMs: number): Promise<void> {
  await run(`DELETE FROM ai_plan_readings WHERE read_at < ?`, [beforeMs]);
}

/**
 * The readings of a provider's windows, from the newest to the oldest.
 *
 * Only the ones of the last `sinceMs` are returned: an older reading
 * belongs to a window that has rolled over, and comparing across the
 * rollover would say the plan had been refilled.
 */
export async function loadPlanReadings(
  providerId: string,
  sinceMs: number
): Promise<PlanReading[]> {
  const rows = (await all(
    `SELECT provider_id, window_kind, window_start, window_end, remaining_percent, read_at
       FROM ai_plan_readings
      WHERE provider_id = ? AND read_at >= ?
      ORDER BY read_at DESC`,
    [providerId, sinceMs]
  )) as Array<{
    provider_id: string;
    window_kind: string;
    window_start: number;
    window_end: number;
    remaining_percent: number;
    read_at: number;
  }>;

  return rows.map((row) => ({
    providerId: row.provider_id,
    windowKind: row.window_kind,
    windowStart: Number(row.window_start),
    windowEnd: Number(row.window_end),
    remainingPercent: Number(row.remaining_percent),
    readAt: Number(row.read_at)
  }));
}

/** A video that the worker has claimed. */
export interface ClaimedVideo {
  imageId: number;
  folderId: number;
  absolutePath: string;
  mtimeMs: number;
}

/**
 * Pull the next pending video and lock it as running. Returns null if queue empty.
 *
 * The claim has to be one statement, not two. When the row is first read and
 * then marked, two workers that ask at the same time read the same row — the
 * lowest pending id — and both work on it: the analysis is paid for twice,
 * and the second worker waits for the row lock of the first one.
 *
 * So the row is picked and marked in the same statement, and the rows that
 * another worker is holding are skipped instead of waited for.
 */
export async function claimNextPending(): Promise<(ClaimedVideo & { contextId: number | null }) | null> {
  const drv = await getDriver();

  if (drv.dialect === 'postgres') {
    const row = (await drv.queryOne<{
      id: number;
      folder_id: number;
      absolute_path: string;
      mtime_ms: number;
    }>(
      `UPDATE images SET ai_status = 'running'
        WHERE id = (
          SELECT id FROM images
           WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'pending'
           ORDER BY id ASC
           FOR UPDATE SKIP LOCKED
           LIMIT 1
        )
        RETURNING id, folder_id, absolute_path, mtime_ms`
    )) as { id: number; folder_id: number; absolute_path: string; mtime_ms: number } | undefined;

    if (row) {
      return {
        imageId: row.id,
        folderId: row.folder_id,
        absolutePath: row.absolute_path,
        mtimeMs: row.mtime_ms,
        contextId: null
      };
    }
  } else {
    // SQLite has no SKIP LOCKED, but it writes one row at a time anyway: the
    // guard on the update is what keeps two workers from taking the same row.
    // A worker that loses the race tries the next row instead of reporting an
    // empty queue.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const row = (await drv.queryOne<{
        id: number;
        folder_id: number;
        absolute_path: string;
        mtime_ms: number;
      }>(
        `SELECT id, folder_id, absolute_path, mtime_ms FROM images
          WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'pending'
          ORDER BY id ASC LIMIT 1`
      )) as { id: number; folder_id: number; absolute_path: string; mtime_ms: number } | undefined;

      if (!row) break;

      const claimed = await drv.execute(
        `UPDATE images SET ai_status = 'running' WHERE id = ? AND ai_status = 'pending'`,
        [row.id]
      );
      if (claimed.rowCount === 0) continue;

      return {
        imageId: row.id,
        folderId: row.folder_id,
        absolutePath: row.absolute_path,
        mtimeMs: row.mtime_ms,
        contextId: null
      };
    }
  }

  // There is nothing fresh left to analyse. Only now the posts that wait for
  // the re-analysis are taken: the fresh posts always come first.
  return claimNextReanalysis();
}

// ─── driver-specific query helpers ─────────────────────────────────────

let cachedDriver: IDbDriver | null = null;

async function getDriver(): Promise<IDbDriver> {
  if (cachedDriver) return cachedDriver;
  cachedDriver = await databaseManager.getConnection();
  return cachedDriver;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

async function all(sql: string, params?: unknown[]): Promise<unknown[]> {
  const drv = await getDriver();
  const result = await drv.query(sql, params);
  return result.rows;
}
async function get(sql: string, params?: unknown[]): Promise<unknown> {
  const drv = await getDriver();
  return await drv.queryOne(sql, params);
}
async function run(sql: string, params?: unknown[]): Promise<unknown> {
  const drv = await getDriver();
  return await drv.execute(sql, params);
}

/** Driver-aware "now" — the migration files use dbmate, which is dialect-aware,
 *  but our SQL helpers run via the driver directly and need the right literal.
 *  SQLite uses datetime('now'); Postgres uses CURRENT_TIMESTAMP. */
async function nowLiteral(): Promise<string> {
  const drv = await getDriver();
  return drv.dialect === 'postgres' ? 'CURRENT_TIMESTAMP' : "datetime('now')";
}

/** Stage timings captured by the analyzer and persisted as one event row. */
export interface AnalysisTimings {
  durationMs: number;
  frameExtractMs: number;
  audioExtractMs: number;
  whisperMs: number;
  llmMs: number;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

/** One analysis outcome. Inserted as a row into ai_analysis_events. */
export interface AnalysisEventInput {
  eventType: "completed" | "failed";
  imageId: number | null;
  folderId: number | null;
  language: string | null;
  domainCount: number | null;
  timings: AnalysisTimings;
  /**
   * The provider that spent the tokens. The usage limits are per provider, so
   * the events have to say whose budget they came out of.
   */
  providerId?: string | null;
  errorKind: string | null;
  errorMessage: string | null;
}

/** Persist one analysis event. Failures to record are swallowed so a stats outage
 *  can't block the actual analysis pipeline. */
export async function recordAnalysisEvent(input: AnalysisEventInput): Promise<void> {
  // The telemetry mirror of the event: the numbers leave the app through
  // OpenTelemetry instead of staying in a chart inside it.
  recordAiUsage({
    providerId: input.providerId ?? null,
    model: input.timings.model || null,
    status: input.eventType === 'failed' ? 'failed' : 'completed',
    imageId: input.imageId,
    folderId: input.folderId,
    durationMs: input.timings.durationMs,
    frameExtractMs: input.timings.frameExtractMs,
    audioExtractMs: input.timings.audioExtractMs,
    whisperMs: input.timings.whisperMs,
    llmMs: input.timings.llmMs,
    inputTokens: input.timings.inputTokens,
    outputTokens: input.timings.outputTokens,
    errorKind: input.errorKind ?? null
  });

  try {
    const nowExpr = await nowLiteral();
    await run(
      `INSERT INTO ai_analysis_events
         (event_type, image_id, folder_id, language, domain_count,
          duration_ms, frame_extract_ms, audio_extract_ms, whisper_ms, llm_ms,
          input_tokens, output_tokens, model, provider_id,
          error_kind, error_message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${nowExpr})`,
      [
        input.eventType,
        input.imageId,
        input.folderId,
        input.language,
        input.domainCount,
        input.timings.durationMs,
        input.timings.frameExtractMs,
        input.timings.audioExtractMs,
        input.timings.whisperMs,
        input.timings.llmMs,
        input.timings.inputTokens,
        input.timings.outputTokens,
        input.timings.model,
        input.providerId,
        input.errorKind,
        input.errorMessage,
      ],
    );
  } catch (e) {
    // Silent: telemetry is best-effort.
  }
}

/** Aggregated stats over a recent time window. Returned by /stats. */
export interface AnalysisStatsSummary {
  windowDays: number;
  totals: {
    completed: number;
    failed: number;
  };
  latencyMs: {
    p50: number | null;
    p90: number | null;
    p99: number | null;
    avg: number | null;
  };
  byStageMs: {
    frameExtract: { avg: number | null; p90: number | null };
    audioExtract: { avg: number | null; p90: number | null };
    whisper: { avg: number | null; p90: number | null };
    llm: { avg: number | null; p90: number | null };
  };
  tokens: {
    totalInput: number;
    totalOutput: number;
    avgPerCall: { input: number | null; output: number | null };
  };
  languages: Array<{ language: string; count: number }>;
  errors: Array<{ kind: string; count: number; sampleMessage: string | null }>;
  lastEventAt: string | null;
}

export async function getAnalysisStats(windowDays = 7): Promise<AnalysisStatsSummary> {
  // SQLite uses strftime('%J','now') to compare against the stored ISO; we
  // store created_at as TEXT via datetime('now'), so a direct string compare
  // is meaningless. For portability we just compare via the driver — both
  // drivers accept ? as a parameter binding.
  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();

  const totalsRow = (await get(
    `SELECT
       SUM(CASE WHEN event_type = 'completed' THEN 1 ELSE 0 END) AS completed,
       SUM(CASE WHEN event_type = 'failed'    THEN 1 ELSE 0 END) AS failed
     FROM ai_analysis_events
     WHERE created_at >= ?`,
    [since],
  )) as { completed: number | null; failed: number | null } | undefined;

  const latRow = (await get(
    `SELECT
       AVG(duration_ms) AS avg,
       MIN(duration_ms) AS mn,
       MAX(duration_ms) AS mx
     FROM ai_analysis_events
     WHERE event_type = 'completed' AND duration_ms IS NOT NULL AND created_at >= ?`,
    [since],
  )) as { avg: number | null; mn: number | null; mx: number | null } | undefined;

  const stageRow = (await get(
    `SELECT
       AVG(frame_extract_ms) AS frame_avg,
       AVG(audio_extract_ms) AS audio_avg,
       AVG(whisper_ms)        AS whisper_avg,
       AVG(llm_ms)            AS llm_avg
     FROM ai_analysis_events
     WHERE event_type = 'completed' AND created_at >= ?`,
    [since],
  )) as {
    frame_avg: number | null;
    audio_avg: number | null;
    whisper_avg: number | null;
    llm_avg: number | null;
  } | undefined;

  const stageP90Row = (await get(
    `SELECT
       frame_extract_ms AS frame_p90,
       audio_extract_ms AS audio_p90,
       whisper_ms        AS whisper_p90,
       llm_ms            AS llm_p90
     FROM (
       SELECT frame_extract_ms, audio_extract_ms, whisper_ms, llm_ms,
              PERCENT_RANK() OVER (ORDER BY COALESCE(frame_extract_ms,0)) AS p
       FROM ai_analysis_events
       WHERE event_type = 'completed' AND created_at >= ?
     ) WHERE p <= 0.9 ORDER BY frame_extract_ms DESC LIMIT 1`,
    [since],
  )) as {
    frame_p90: number | null;
    audio_p90: number | null;
    whisper_p90: number | null;
    llm_p90: number | null;
  } | undefined;

  const tokensRow = (await get(
    `SELECT
       COALESCE(SUM(input_tokens),  0) AS in_total,
       COALESCE(SUM(output_tokens), 0) AS out_total,
       AVG(input_tokens)  AS in_avg,
       AVG(output_tokens) AS out_avg
     FROM ai_analysis_events
     WHERE event_type = 'completed' AND created_at >= ?`,
    [since],
  )) as { in_total: number; out_total: number; in_avg: number | null; out_avg: number | null } | undefined;

  const languages = (await all(
    `SELECT language, COUNT(*) AS n
     FROM ai_analysis_events
     WHERE event_type = 'completed' AND language IS NOT NULL AND created_at >= ?
     GROUP BY language
     ORDER BY n DESC
     LIMIT 20`,
    [since],
  )) as Array<{ language: string; n: number }>;

  const errors = (await all(
    `SELECT error_kind, COUNT(*) AS n, MAX(error_message) AS sample
     FROM ai_analysis_events
     WHERE event_type = 'failed' AND error_kind IS NOT NULL AND created_at >= ?
     GROUP BY error_kind
     ORDER BY n DESC
     LIMIT 20`,
    [since],
  )) as Array<{ error_kind: string; n: number; sample: string | null }>;

  const lastRow = (await get(
    `SELECT MAX(created_at) AS last FROM ai_analysis_events`,
  )) as { last: string | null } | undefined;

  const completed = totalsRow?.completed ?? 0;
  const failed = totalsRow?.failed ?? 0;
  const totalCalls = completed + failed;

  return {
    windowDays,
    totals: { completed, failed },
    latencyMs: {
      avg: latRow?.avg ? Math.round(latRow.avg) : null,
      p50: latRow?.mn ? Math.round((latRow.mn + (latRow.mx ?? latRow.mn)) / 2) : null,
      p90: null, // exact percentiles need a window function; left as null
      p99: null,
    },
    byStageMs: {
      frameExtract: { avg: stageRow?.frame_avg ? Math.round(stageRow.frame_avg) : null, p90: stageP90Row?.frame_p90 ? Math.round(stageP90Row.frame_p90) : null },
      audioExtract: { avg: stageRow?.audio_avg  ? Math.round(stageRow.audio_avg)  : null, p90: stageP90Row?.audio_p90 ? Math.round(stageP90Row.audio_p90) : null },
      whisper:      { avg: stageRow?.whisper_avg ? Math.round(stageRow.whisper_avg) : null, p90: stageP90Row?.whisper_p90 ? Math.round(stageP90Row.whisper_p90) : null },
      llm:          { avg: stageRow?.llm_avg     ? Math.round(stageRow.llm_avg)     : null, p90: stageP90Row?.llm_p90 ? Math.round(stageP90Row.llm_p90) : null },
    },
    tokens: {
      totalInput:  tokensRow?.in_total  ?? 0,
      totalOutput: tokensRow?.out_total ?? 0,
      avgPerCall: {
        input:  completed && tokensRow?.in_avg  ? Math.round(tokensRow.in_avg)  : null,
        output: completed && tokensRow?.out_avg ? Math.round(tokensRow.out_avg) : null,
      },
    },
    languages: languages.map((l) => ({ language: l.language, count: l.n })),
    errors: errors.map((e) => ({ kind: e.error_kind, count: e.n, sampleMessage: e.sample })),
    lastEventAt: lastRow?.last ?? null,
    // suppress unused-var
    _totalCalls: totalCalls,
  } as AnalysisStatsSummary & { _totalCalls: number };
}


/** A single synonym/alias awaiting admin confirmation in the Settings UI. */
export interface PendingSynonym {
  id: number;
  canonicalDomain: string;
  proposedAlias: string;
  sourceVideoId: number | null;
  confidence: number | null;
  reason: string | null;
  detectedAt: string;
  status: 'pending' | 'approved' | 'rejected';
  resolvedAt: string | null;
}

/**
 * How long the context of the canonicalizer is kept.
 *
 * The context is the list of the domains and the languages that are already
 * known. It is read before every video that goes through the canonicalizer,
 * and it changes when a new domain is found — which is rare compared to how
 * often it is read.
 */
const CANONICAL_CONTEXT_TTL_MS = 60_000;

/** Existing domains (just names + counts) for the laya prompt context. */
export async function getExistingDomainsForCanonicalization(
  limit = 500,
): Promise<{ name: string; videoCount: number }[]> {
  return getCacheService().getOrLoad(
    'ai:canonical:domains',
    CANONICAL_CONTEXT_TTL_MS,
    async () => {
      const rows = (await all(
        `SELECT domain AS name, video_count AS video_count
         FROM ai_domain_nodes
         ORDER BY video_count DESC, domain ASC
         LIMIT ?`,
        [limit],
      )) as Array<{ name: string; video_count: number }>;
      return rows.map((r) => ({ name: r.name, videoCount: r.video_count }));
    }
  );
}

/** Distinct languages used in analyzed videos. */
export async function getExistingLanguagesForCanonicalization(): Promise<string[]> {
  return getCacheService().getOrLoad(
    'ai:canonical:languages',
    CANONICAL_CONTEXT_TTL_MS,
    async () => {
      const rows = (await all(
        `SELECT DISTINCT ai_language AS language
         FROM images
         WHERE ai_language IS NOT NULL AND ai_language <> ''`,
      )) as Array<{ language: string }>;
      return rows.map((r) => r.language);
    }
  );
}

/**
 * Forgets the context of the canonicalizer.
 *
 * Called when a domain is added or renamed, so the next video sees it.
 */
export async function invalidateCanonicalizationContext(): Promise<void> {
  const cache = getCacheService();
  await cache.invalidate('ai:canonical:domains');
  await cache.invalidate('ai:canonical:languages');
}

/** Insert a new domain that laya classified as novel. */
export async function registerNewDomain(name: string): Promise<void> {
  const d = name.trim().toLowerCase();
  if (!d) return;
  const nowExpr = await nowLiteral();
  await run(
    `INSERT INTO ai_domain_nodes
       (domain, video_count, folder_count, first_seen_at, last_seen_at, languages, description, first_seen_via_laya)
     VALUES (?, 1, 0, ${nowExpr}, ${nowExpr}, NULL, NULL, 'new')
     ON CONFLICT(domain) DO NOTHING`,
    [d],
  );
  // A new domain changes the list the canonicalizer works with, so the
  // cached list is dropped: the next video has to see it.
  await invalidateCanonicalizationContext();
}

/** Touch an existing domain (laya confirmed it was a match). */
export async function touchExistingDomain(name: string): Promise<void> {
  const d = name.trim().toLowerCase();
  if (!d) return;
  const nowExpr = await nowLiteral();
  await run(
    `UPDATE ai_domain_nodes SET last_seen_at = ${nowExpr} WHERE domain = ?`,
    [d],
  );
}

/**
 * Persist laya's canonicalization decision on a single video.
 * Sets images.ai_domains and images.ai_language to the canonical values,
 * and writes the JSON blob on the most recent ai_analysis_events row.
 */
export async function applyCanonicalization(
  imageId: number,
  domains: string[],
  language: string | null,
  layaBlob: string,
): Promise<void> {
  await run(
    `UPDATE images
     SET ai_domains = ?, ai_language = ?
     WHERE id = ?`,
    [JSON.stringify(domains), language, imageId],
  );
  await run(
    `UPDATE ai_analysis_events
     SET laya_classification = ?
     WHERE id = (
       SELECT id FROM ai_analysis_events
       WHERE image_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 1
     )`,
    [layaBlob, imageId],
  );
}

/** How many domains the taxonomy has. */
export async function countDomains(): Promise<number> {
  const row = await get(
    `SELECT COUNT(*) AS n FROM ai_domain_nodes`
  ) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * A post whose taxonomy may have moved on without it.
 *
 * A post is a candidate when a domain was created *after* the post was
 * analysed: that domain was not on the table when the post was filed, so it
 * may fit better than the one the post got.
 */
export interface PostCanonicalization {
  imageId: number;
  summary: string | null;
  transcript: string | null;
  language: string | null;
  analyzedAt: string | null;
  /** The domains the post is filed under right now. */
  currentDomains: string[];
  /** The domains the analysis originally proposed. */
  suggestedDomains: string[];
}

/** Parse the JSON array in `ai_domains`, tolerating anything. */
function parseDomainArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

/**
 * The posts that may deserve a better domain.
 *
 * The original suggestions are recovered from the canonicalizer's own record
 * on the analysis event — the canonical domains replaced them on the image.
 */
export async function findPostsNeedingRecanonicalization(
  limit = 200
): Promise<PostCanonicalization[]> {
  const rows = (await all(
    `SELECT i.id AS id,
            i.ai_summary AS summary,
            i.ai_transcript AS transcript,
            i.ai_language AS language,
            i.ai_analyzed_at AS analyzed_at,
            i.ai_domains AS ai_domains,
            (SELECT e.laya_classification
               FROM ai_analysis_events e
              WHERE e.image_id = i.id AND e.laya_classification IS NOT NULL
              ORDER BY e.created_at DESC, e.id DESC
              LIMIT 1) AS laya_blob
       FROM images i
      WHERE i.ai_status = 'ok'
        AND i.ai_domains IS NOT NULL
        AND i.ai_domains <> '[]'
        AND EXISTS (
              SELECT 1 FROM ai_domain_nodes d
               WHERE d.first_seen_at > i.ai_analyzed_at
            )
      ORDER BY i.ai_analyzed_at ASC
      LIMIT ?`,
    [limit]
  )) as Array<{
    id: number;
    summary: string | null;
    transcript: string | null;
    language: string | null;
    analyzed_at: string | null;
    ai_domains: string | null;
    laya_blob: string | null;
  }>;

  return rows.map((row) => ({
    imageId: row.id,
    summary: row.summary,
    transcript: row.transcript,
    language: row.language,
    analyzedAt: row.analyzed_at,
    currentDomains: parseDomainArray(row.ai_domains),
    suggestedDomains: suggestedDomainsFrom(row.laya_blob, row.ai_domains)
  }));
}

/**
 * The domains the analysis originally proposed.
 *
 * The canonicalizer's record holds them: every decision names the domain it
 * was asked about. Without it the canonical domains are used, which still
 * lets laya find a better home for them.
 */
function suggestedDomainsFrom(
  blob: string | null,
  fallback: string | null
): string[] {
  if (blob) {
    try {
      const parsed = JSON.parse(blob) as {
        domains?: Array<{ original?: string }>;
      };
      const originals = (parsed.domains ?? [])
        .map((entry) => (typeof entry.original === "string" ? entry.original : ""))
        .filter((entry) => entry !== "");
      if (originals.length > 0) return originals;
    } catch {
      // A corrupt blob is not fatal — fall back to the canonical domains.
    }
  }
  return parseDomainArray(fallback);
}

/** Record a pending synonym awaiting admin confirmation. */
export async function recordPendingSynonym(
  canonicalDomain: string,
  proposedAlias: string,
  sourceVideoId: number | null,
  confidence: number | null,
  reason: string | null,
): Promise<void> {
  await run(
    `INSERT INTO ai_synonym_pending
       (canonical_domain, proposed_alias, source_video_id, confidence, reason)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (canonical_domain, proposed_alias) DO NOTHING`,
    [
      canonicalDomain.trim().toLowerCase(),
      proposedAlias.trim().toLowerCase(),
      sourceVideoId,
      confidence,
      reason,
    ],
  );
}

export async function listPendingSynonyms(limit = 100): Promise<PendingSynonym[]> {
  const rows = (await all(
    `SELECT id, canonical_domain, proposed_alias, source_video_id,
            confidence, reason, detected_at, status, resolved_at
     FROM ai_synonym_pending
     WHERE status = 'pending'
     ORDER BY detected_at DESC
     LIMIT ?`,
    [limit],
  )) as Array<{
    id: number;
    canonical_domain: string;
    proposed_alias: string;
    source_video_id: number | null;
    confidence: number | null;
    reason: string | null;
    detected_at: string;
    status: 'pending';
    resolved_at: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    canonicalDomain: r.canonical_domain,
    proposedAlias: r.proposed_alias,
    sourceVideoId: r.source_video_id,
    confidence: r.confidence,
    reason: r.reason,
    detectedAt: r.detected_at,
    status: r.status,
    resolvedAt: r.resolved_at,
  }));
}

export async function resolvePendingSynonym(
  id: number,
  resolution: 'approved' | 'rejected',
): Promise<void> {
  const nowExpr = await nowLiteral();
  await run(
    `UPDATE ai_synonym_pending
     SET status = ?, resolved_at = ${nowExpr}
     WHERE id = ?`,
    [resolution, id],
  );
}

// ---------------------------------------------------------------------------
// The context of an analysis, and the history of the analyses
// ---------------------------------------------------------------------------

/**
 * How many domains the context holds.
 *
 * The canonicalizer is offered the domains that exist, and it is offered a
 * list, not a library: the most used ones are the ones a post can land on.
 */
const CONTEXT_DOMAIN_LIMIT = 500;

/**
 * How many folders the context holds.
 *
 * The folders are the ones with the most analysed videos: a folder with
 * three videos says nothing about the library.
 */
const CONTEXT_FOLDER_LIMIT = 1000;

/**
 * The context is retrieved once for a whole pass.
 *
 * It holds everything the analysis can know about the library at that
 * moment: the taxonomy that exists, the domains that live together, the
 * languages, and what is known about the folders.
 *
 * The retrieval is a handful of reads, and it is done once — not once per
 * post.
 */
export async function captureAnalysisContext(): Promise<AnalysisContext> {
  const capturedAt = new Date().toISOString();

  const [domainRows, edgeRows, languageRows, folderRows, counted] = await Promise.all([
    all(
      `SELECT domain, video_count, folder_count, languages
         FROM ai_domain_nodes
        ORDER BY video_count DESC, domain ASC`
    ) as Promise<Array<{ domain: string; video_count: number; folder_count: number; languages: string | null }>>,
    all(
      `SELECT source_domain, target_domain, weight
         FROM ai_domain_edges
        WHERE weight > 1
        ORDER BY weight DESC, source_domain ASC`
    ) as Promise<Array<{ source_domain: string; target_domain: string; weight: number }>>,
    all(
      `SELECT DISTINCT ai_language AS language
         FROM images
        WHERE ai_language IS NOT NULL AND ai_language <> '' AND ai_status = 'ok'
        ORDER BY ai_language ASC`
    ) as Promise<Array<{ language: string }>>,
    all(
      `SELECT r.folder_id, r.summary, r.top_domains, r.language, r.video_count, r.analyzed_count,
              f.name AS folder_name
         FROM ai_folder_rollup r
         LEFT JOIN folders f ON f.id = r.folder_id
        ORDER BY r.folder_id ASC`
    ) as Promise<
      Array<{
        folder_id: number;
        summary: string | null;
        top_domains: string | null;
        language: string | null;
        video_count: number;
        analyzed_count: number;
        folder_name: string | null;
      }>
    >,
    get(
      `SELECT
         (SELECT COUNT(*) FROM images WHERE ai_status = 'ok' AND is_deleted = 0) AS analysed,
         (SELECT COUNT(*) FROM images WHERE ai_status = 'pending' AND is_deleted = 0) AS pending`
    ) as Promise<{ analysed: number; pending: number } | undefined>
  ]);

  return {
    capturedAt,
    domains: domainRows
      .slice(0, CONTEXT_DOMAIN_LIMIT)
      .map((row) => ({
        name: row.domain,
        videoCount: Number(row.video_count ?? 0),
        folderCount: Number(row.folder_count ?? 0),
        languages: row.languages ? row.languages.split(',').filter((entry) => entry.trim() !== '') : []
      })),
    edges: edgeRows.map((row) => ({
      source: row.source_domain,
      target: row.target_domain,
      weight: Number(row.weight ?? 0)
    })),
    // The languages of the posts that were analysed, plus the ones the
    // taxonomy knows: a language that only lives in a domain still belongs
    // to the context.
    languages: [
      ...new Set([
        ...languageRows.map((row) => row.language),
        ...domainRows.flatMap((row) =>
          row.languages ? row.languages.split(',').map((entry) => entry.trim()) : []
        )
      ])
    ]
      .filter((entry) => entry !== '')
      .sort(),
    folders: folderRows
      .slice(0, CONTEXT_FOLDER_LIMIT)
      .map((row) => ({
        folderId: Number(row.folder_id),
        name: row.folder_name ?? `folder ${row.folder_id}`,
        summary: row.summary ?? null,
        topDomains: row.top_domains ? row.top_domains.split(',').filter((entry) => entry.trim() !== '') : [],
        language: row.language ?? null,
        videoCount: Number(row.video_count ?? 0),
        analyzedCount: Number(row.analyzed_count ?? 0)
      })),
    analysedCount: Number(counted?.analysed ?? 0),
    pendingCount: Number(counted?.pending ?? 0)
  };
}

/**
 * Keeps a context.
 *
 * The same context is only kept once: a snapshot that holds what another
 * snapshot already holds is the same snapshot.
 */
export async function storeContextSnapshot(
  context: AnalysisContext
): Promise<ContextSnapshot> {
  const contentHash = hashContext(context);
  const payload = JSON.stringify(context);

  const existing = (await get(
    `SELECT id, kind, content_hash, created_at, domain_count, language_count, folder_count, analysed_count
       FROM ai_context_snapshots
      WHERE content_hash = ?`,
    [contentHash]
  )) as {
    id: number;
    kind: string;
    content_hash: string;
    created_at: string;
    domain_count: number;
    language_count: number;
    folder_count: number;
    analysed_count: number;
  } | undefined;

  if (existing) {
    return {
      id: Number(existing.id),
      kind: existing.kind,
      contentHash: existing.content_hash,
      createdAt: String(existing.created_at),
      domainCount: Number(existing.domain_count),
      languageCount: Number(existing.language_count),
      folderCount: Number(existing.folder_count),
      analysedCount: Number(existing.analysed_count)
    };
  }

  const nowExpr = await nowLiteral();
  await run(
    `INSERT INTO ai_context_snapshots
       (kind, payload, content_hash, domain_count, language_count, folder_count, analysed_count, created_at)
     VALUES ('full', ?, ?, ?, ?, ?, ?, ${nowExpr})`,
    [
      payload,
      contentHash,
      context.domains.length,
      context.languages.length,
      context.folders.length,
      context.analysedCount
    ]
  );

  // The row is read back: the id of a new row is not something every
  // database hands out the same way.
  const stored = (await get(
    `SELECT id, kind, content_hash, created_at, domain_count, language_count, folder_count, analysed_count
       FROM ai_context_snapshots
      WHERE content_hash = ?`,
    [contentHash]
  )) as {
    id: number;
    kind: string;
    content_hash: string;
    created_at: string;
    domain_count: number;
    language_count: number;
    folder_count: number;
    analysed_count: number;
  } | undefined;

  if (!stored) {
    throw new Error('the context snapshot could not be stored');
  }

  return {
    id: Number(stored.id),
    kind: stored.kind,
    contentHash: stored.content_hash,
    createdAt: String(stored.created_at),
    domainCount: Number(stored.domain_count),
    languageCount: Number(stored.language_count),
    folderCount: Number(stored.folder_count),
    analysedCount: Number(stored.analysed_count)
  };
}

/** One snapshot, without its body. */
function toContextSnapshot(row: Record<string, unknown>): ContextSnapshot {
  return {
    id: Number(row.id),
    kind: String(row.kind ?? 'full'),
    contentHash: String(row.content_hash ?? ''),
    createdAt: String(row.created_at ?? ''),
    domainCount: Number(row.domain_count ?? 0),
    languageCount: Number(row.language_count ?? 0),
    folderCount: Number(row.folder_count ?? 0),
    analysedCount: Number(row.analysed_count ?? 0)
  };
}

/** The snapshots, newest first. */
export async function listContextSnapshots(limit = 20): Promise<ContextSnapshot[]> {
  const rows = (await all(
    `SELECT id, kind, content_hash, created_at, domain_count, language_count, folder_count, analysed_count
       FROM ai_context_snapshots
      ORDER BY created_at DESC, id DESC
      LIMIT ?`,
    [limit]
  )) as Array<Record<string, unknown>>;

  return rows.map(toContextSnapshot);
}

/**
 * The bodies of the snapshots that were read, by their id.
 *
 * The body is big and it is the same for every post of the pass, so it is
 * read once and kept here: the analysis of the next thousand posts must
 * not read it a thousand times.
 */
const snapshotBodies = new Map<number, AnalysisContext>();

/** One snapshot with the context it holds. */
export async function readContextSnapshot(id: number): Promise<ContextSnapshotWithBody | null> {
  let body = snapshotBodies.get(id) ?? null;

  if (!body) {
    const row = (await get(`SELECT payload FROM ai_context_snapshots WHERE id = ?`, [
      id
    ])) as { payload: string } | undefined;

    if (!row) return null;

    try {
      body = JSON.parse(row.payload) as AnalysisContext;
    } catch {
      return null;
    }

    // The bodies of the old passes are dropped: the memory of the process
    // is not a place to keep the knowledge of every pass ever made.
    if (snapshotBodies.size > 4) {
      snapshotBodies.delete(snapshotBodies.keys().next().value as number);
    }
    snapshotBodies.set(id, body);
  }

  const row = (await get(
    `SELECT id, kind, content_hash, created_at, domain_count, language_count, folder_count, analysed_count
       FROM ai_context_snapshots
      WHERE id = ?`,
    [id]
  )) as Record<string, unknown> | undefined;

  if (!row) return null;

  return { ...toContextSnapshot(row), context: body };
}

/** The key of the setting that names the context the next analyses use. */
export const AI_ANALYSIS_CONTEXT_SETTING_KEY = 'ai_analysis.context_id';

/** The context the next analyses use, with its body. */
export async function readActiveContext(): Promise<ContextSnapshotWithBody | null> {
  const raw = (await get(
    `SELECT value FROM app_settings WHERE key = ?`,
    [AI_ANALYSIS_CONTEXT_SETTING_KEY]
  )) as { value: string } | undefined;

  const id = Number(raw?.value ?? 0);
  if (!Number.isFinite(id) || id <= 0) return null;

  return readContextSnapshot(id);
}

/**
 * Names the context the next analyses use.
 *
 * The setting is what a pass points at: the analyses that follow are
 * analysed with that context, and every one of them records it.
 */
export async function setActiveContext(id: number | null): Promise<void> {
  const nowExpr = await nowLiteral();
  if (id === null) {
    await run(`DELETE FROM app_settings WHERE key = ?`, [AI_ANALYSIS_CONTEXT_SETTING_KEY]);
    return;
  }

  await run(
    `INSERT INTO app_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [AI_ANALYSIS_CONTEXT_SETTING_KEY, String(id)]
  );
  void nowExpr;
}

/** One analysis of a post, as it is kept. */
export interface AnalysisRun {
  readonly id: number;
  readonly imageId: number;
  readonly folderId: number | null;
  readonly runNumber: number;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly status: string;
  readonly parameters: string | null;
  readonly contextId: number | null;
  readonly contextHash: string | null;
  readonly summary: string | null;
  readonly summaryEn: string | null;
  readonly summaryEs: string | null;
  readonly domains: string | null;
  readonly tags: string | null;
  readonly language: string | null;
  readonly sentiment: string | null;
  readonly transcript: string | null;
  readonly durationMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly errorKind: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
}

/** What one analysis of a post is recorded with. */
export interface AnalysisRunInput {
  readonly imageId: number;
  readonly folderId: number | null;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly status: 'ok' | 'failed' | 'skipped';
  readonly parameters: unknown;
  readonly contextId: number | null;
  readonly contextHash: string | null;
  readonly summary: string | null;
  readonly summaryEn?: string | null;
  readonly summaryEs?: string | null;
  readonly domains: string[] | null;
  readonly tags: string[] | null;
  readonly language: string | null;
  readonly sentiment: string | null;
  readonly transcript: string | null;
  readonly durationMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly errorKind: string | null;
  readonly errorMessage: string | null;
}

/**
 * How many times a post has been analysed.
 *
 * The number is read from the history, so it is the number of analyses that
 * were really made.
 */
export async function countAnalysisRuns(imageId: number): Promise<number> {
  const row = (await get(
    `SELECT COUNT(*) AS n FROM ai_analysis_runs WHERE image_id = ?`,
    [imageId]
  )) as { n: number } | undefined;

  return Number(row?.n ?? 0);
}

/**
 * Keeps one analysis of a post.
 *
 * The history grows: every analysis adds a row, and the run number says
 * which one it was.
 */
export async function recordAnalysisRun(input: AnalysisRunInput): Promise<number> {
  const runNumber = (await countAnalysisRuns(input.imageId)) + 1;
  const nowExpr = await nowLiteral();

  await run(
    `INSERT INTO ai_analysis_runs
       (image_id, folder_id, run_number, provider_id, model, status, parameters,
        context_id, context_hash, summary, summary_en, summary_es, domains, tags,
        language, sentiment, transcript, duration_ms, input_tokens, output_tokens,
        error_kind, error_message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${nowExpr})`,
    [
      input.imageId,
      input.folderId,
      runNumber,
      input.providerId,
      input.model,
      input.status,
      input.parameters === null || input.parameters === undefined
        ? null
        : JSON.stringify(input.parameters),
      input.contextId,
      input.contextHash,
      input.summary,
      input.summaryEn ?? null,
      input.summaryEs ?? null,
      input.domains ? JSON.stringify(input.domains) : null,
      input.tags ? JSON.stringify(input.tags) : null,
      input.language,
      input.sentiment,
      input.transcript,
      input.durationMs,
      input.inputTokens,
      input.outputTokens,
      input.errorKind,
      input.errorMessage
    ]
  );

  return runNumber;
}

/** The history of a post, oldest first. */
export async function listAnalysisRuns(imageId: number, limit = 50): Promise<AnalysisRun[]> {
  const rows = (await all(
    `SELECT id, image_id, folder_id, run_number, provider_id, model, status, parameters,
            context_id, context_hash, summary, summary_en, summary_es, domains, tags,
            language, sentiment, transcript, duration_ms, input_tokens, output_tokens,
            error_kind, error_message, created_at
       FROM ai_analysis_runs
      WHERE image_id = ?
      ORDER BY run_number ASC
      LIMIT ?`,
    [imageId, limit]
  )) as Array<Record<string, unknown>>;

  return rows.map((row) => ({
    id: Number(row.id),
    imageId: Number(row.image_id),
    folderId: row.folder_id === null || row.folder_id === undefined ? null : Number(row.folder_id),
    runNumber: Number(row.run_number),
    providerId: row.provider_id === null || row.provider_id === undefined ? null : String(row.provider_id),
    model: row.model === null || row.model === undefined ? null : String(row.model),
    status: String(row.status ?? ''),
    parameters: row.parameters === null || row.parameters === undefined ? null : String(row.parameters),
    contextId: row.context_id === null || row.context_id === undefined ? null : Number(row.context_id),
    contextHash: row.context_hash === null || row.context_hash === undefined ? null : String(row.context_hash),
    summary: row.summary === null || row.summary === undefined ? null : String(row.summary),
    summaryEn: row.summary_en === null || row.summary_en === undefined ? null : String(row.summary_en),
    summaryEs: row.summary_es === null || row.summary_es === undefined ? null : String(row.summary_es),
    domains: row.domains === null || row.domains === undefined ? null : String(row.domains),
    tags: row.tags === null || row.tags === undefined ? null : String(row.tags),
    language: row.language === null || row.language === undefined ? null : String(row.language),
    sentiment: row.sentiment === null || row.sentiment === undefined ? null : String(row.sentiment),
    transcript: row.transcript === null || row.transcript === undefined ? null : String(row.transcript),
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    inputTokens: row.input_tokens === null || row.input_tokens === undefined ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens === null || row.output_tokens === undefined ? null : Number(row.output_tokens),
    errorKind: row.error_kind === null || row.error_kind === undefined ? null : String(row.error_kind),
    errorMessage: row.error_message === null || row.error_message === undefined ? null : String(row.error_message),
    createdAt: String(row.created_at ?? '')
  }));
}

/** How many analyses were made in the whole library. */
export async function countAllAnalysisRuns(): Promise<number> {
  const row = (await get(`SELECT COUNT(*) AS n FROM ai_analysis_runs`)) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Marks the posts that were already analysed as pending again.
 *
 * The knowledge of the post is not lost: the history keeps every analysis,
 * and the new analysis is added to it.
 */
export async function markAnalysedAsPending(options: {
  folderId?: number | null;
  limit?: number | null;
}): Promise<number> {
  const folderClause =
    options.folderId === null || options.folderId === undefined ? '' : ' AND folder_id = ?';
  const params: unknown[] = [];

  if (folderClause) params.push(options.folderId);

  // The posts to mark are picked first: an UPDATE with an ORDER BY and a
  // LIMIT is not something both databases understand.
  const limitClause = options.limit && options.limit > 0 ? ` LIMIT ${Math.floor(options.limit)}` : '';
  const rows = (await all(
    `SELECT id
       FROM images
      WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'ok'${folderClause}
      ORDER BY id ASC${limitClause}`,
    params
  )) as Array<{ id: number }>;

  if (rows.length === 0) return 0;

  const placeholders = rows.map(() => '?').join(', ');
  const result = (await run(
    `UPDATE images
        SET ai_status = 'pending', ai_error = NULL, ai_queued_at = ?
      WHERE id IN (${placeholders})`,
    [new Date().toISOString(), ...rows.map((row) => row.id)]
  )) as { rowCount?: number; rowsAffected?: number };

  return result.rowCount ?? result.rowsAffected ?? 0;
}

/**
 * The context an analysis is run with.
 *
 * When a pass has named a context, that is the one: the whole pass is
 * analysed with the same knowledge, so the answers can be compared with each
 * other. A post of a re-analysis carries the context of its pass, and the
 * active context is the one for everything else.
 *
 * Without one, the live context is used — and it is kept for a while, so it
 * is retrieved once and not once per post.
 */
export async function resolveAnalysisContext(preferredSnapshotId?: number | null): Promise<{
  context: AnalysisContext;
  snapshotId: number | null;
  contentHash: string;
}> {
  if (preferredSnapshotId && preferredSnapshotId > 0) {
    const preferred = await readContextSnapshot(preferredSnapshotId);
    if (preferred) {
      return {
        context: preferred.context,
        snapshotId: preferred.id,
        contentHash: preferred.contentHash
      };
    }
  }

  const activeId = await getCacheService().getOrLoad(
    'ai:active-context-id',
    5_000,
    async () => {
      const raw = (await get(`SELECT value FROM app_settings WHERE key = ?`, [
        AI_ANALYSIS_CONTEXT_SETTING_KEY
      ])) as { value: string } | undefined;
      return Number(raw?.value ?? 0);
    }
  );

  if (activeId > 0) {
    const snapshot = await readContextSnapshot(activeId);
    if (snapshot) {
      return {
        context: snapshot.context,
        snapshotId: snapshot.id,
        contentHash: snapshot.contentHash
      };
    }
  }

  const context = await getCacheService().getOrLoad(
    'ai:context:live',
    300_000,
    captureAnalysisContext
  );

  return { context, snapshotId: null, contentHash: hashContext(context) };
}

// ---------------------------------------------------------------------------
// The re-analysis: the posts that wait, and whether the library is ready
// ---------------------------------------------------------------------------

/**
 * How well the library is ready for a re-analysis.
 *
 * The re-analysis gives every post the context of the library it is in. It
 * only makes sense when the library is known: every post analysed, the
 * taxonomy settled, and nothing waiting.
 */
export interface ReadinessCheck {
  readonly name: string;
  /** False when the check stops the re-analysis. */
  readonly ok: boolean;
  /** True when the check has to be answered before the re-analysis. */
  readonly blocking: boolean;
  readonly detail: string;
}

export interface ContextReadiness {
  /** True when nothing blocks the re-analysis. */
  readonly ready: boolean;
  readonly checks: ReadinessCheck[];
}

/**
 * Whether the library is ready for a re-analysis.
 *
 * The checks that block are the ones the re-analysis cannot do without: the
 * posts that are still waiting, the ones that failed, the aliases a human
 * has to decide, and the canonicalizer — without it the pass would file the
 * posts without the context.
 */
export async function getContextReadiness(options: {
  canonicalizerEnabled?: boolean;
} = {}): Promise<ContextReadiness> {
  const [counts, synonyms, domains, rollups] = await Promise.all([
    get(
      `SELECT
         (SELECT COUNT(*) FROM images WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'pending') AS pending,
         (SELECT COUNT(*) FROM images WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'failed') AS failed,
         (SELECT COUNT(*) FROM images WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'ok') AS analysed,
         (SELECT COUNT(*) FROM images WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'reanalysis') AS reanalysis`
    ) as Promise<{ pending: number; failed: number; analysed: number; reanalysis: number } | undefined>,
    get(`SELECT COUNT(*) AS n FROM ai_synonym_pending WHERE status = 'pending'`) as Promise<
      { n: number } | undefined
    >,
    get(
      `SELECT (SELECT COUNT(*) FROM ai_domain_nodes) AS domains,
              (SELECT COUNT(DISTINCT ai_language) FROM images WHERE ai_language IS NOT NULL AND ai_language <> '') AS languages`
    ) as Promise<{ domains: number; languages: number } | undefined>,
    get(
      `SELECT (SELECT COALESCE(SUM(analyzed_count), 0) FROM ai_folder_rollup) AS rolled,
              (SELECT COUNT(*) FROM ai_folder_rollup) AS folders`
    ) as Promise<{ rolled: number; folders: number } | undefined>
  ]);

  const pending = Number(counts?.pending ?? 0);
  const failed = Number(counts?.failed ?? 0);
  const analysed = Number(counts?.analysed ?? 0);
  const synonymCount = Number(synonyms?.n ?? 0);
  const domainCount = Number(domains?.domains ?? 0);
  const languageCount = Number(domains?.languages ?? 0);
  const rolled = Number(rollups?.rolled ?? 0);

  const checks: ReadinessCheck[] = [
    {
      name: 'backlog',
      ok: pending === 0,
      blocking: true,
      detail:
        pending === 0
          ? 'every video has been analysed'
          : `${pending} video(s) are still waiting to be analysed`
    },
    {
      name: 'failures',
      ok: failed === 0,
      blocking: true,
      detail:
        failed === 0
          ? 'no video failed'
          : `${failed} video(s) failed and are not analysed`
    },
    {
      name: 'synonyms',
      ok: synonymCount === 0,
      blocking: true,
      detail:
        synonymCount === 0
          ? 'the taxonomy has no alias waiting for a decision'
          : `${synonymCount} alias(es) are waiting for a decision; the taxonomy is not settled`
    },
    {
      name: 'canonicalizer',
      ok: options.canonicalizerEnabled !== false,
      blocking: true,
      detail:
        options.canonicalizerEnabled === false
          ? 'the canonicalizer is off, so the pass would file the posts without the context'
          : 'the canonicalizer is on'
    },
    {
      name: 'rollups',
      ok: rolled >= analysed,
      blocking: false,
      detail:
        rolled >= analysed
          ? `the folders know about the ${analysed} analysed posts`
          : `the folders know about ${rolled} of the ${analysed} analysed posts`
    },
    {
      name: 'taxonomy',
      ok: domainCount > 0,
      blocking: false,
      detail: `${domainCount} domains and ${languageCount} languages`
    }
  ];

  return {
    ready: checks.every((check) => !check.blocking || check.ok),
    checks
  };
}

/**
 * Puts the posts that were analysed in the queue of the re-analysis.
 *
 * They do not go back into the normal queue: the fresh posts come first,
 * and the re-analysis waits until there is nothing else left.
 *
 * The posts keep their analysis until the re-analysis replaces it.
 */
export async function queueAnalysedForReanalysis(options: {
  folderId?: number | null;
  limit?: number | null;
  contextId?: number | null;
  requestedBy?: string | null;
}): Promise<number> {
  const folderClause =
    options.folderId === null || options.folderId === undefined ? '' : ' AND folder_id = ?';
  const params: unknown[] = [];

  if (folderClause) params.push(options.folderId);

  const limitClause =
    options.limit && options.limit > 0 ? ` LIMIT ${Math.floor(options.limit)}` : '';
  const rows = (await all(
    `SELECT id
       FROM images
      WHERE media_type = 'video' AND is_deleted = 0 AND ai_status = 'ok'${folderClause}
      ORDER BY id ASC${limitClause}`,
    params
  )) as Array<{ id: number }>;

  if (rows.length === 0) return 0;

  const nowExpr = await nowLiteral();
  for (const row of rows) {
    await run(
      `INSERT INTO ai_reanalysis_queue (image_id, context_id, requested_by, requested_at)
       VALUES (?, ?, ?, ${nowExpr})
       ON CONFLICT(image_id) DO UPDATE SET context_id = excluded.context_id`,
      [row.id, options.contextId ?? null, options.requestedBy ?? null]
    );
  }

  return rows.length;
}

/** How many posts wait for the re-analysis. */
export async function countReanalysisQueued(): Promise<number> {
  const row = (await get(`SELECT COUNT(*) AS n FROM ai_reanalysis_queue`)) as
    | { n: number }
    | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Takes the next post of the re-analysis.
 *
 * It is only called when there is nothing else left to analyse: the fresh
 * posts come first.
 */
export async function claimNextReanalysis(): Promise<
  (ClaimedVideo & { contextId: number | null }) | null
> {
  const row = (await get(
    `SELECT q.image_id, q.context_id, i.folder_id, i.absolute_path, i.mtime_ms
       FROM ai_reanalysis_queue q
       JOIN images i ON i.id = q.image_id
      WHERE i.ai_status = 'ok'
      ORDER BY q.image_id ASC
      LIMIT 1`
  )) as
    | { image_id: number; context_id: number | null; folder_id: number; absolute_path: string; mtime_ms: number }
    | undefined;

  if (!row) return null;

  // The post is claimed the same way a fresh one is: it becomes 'running',
  // and it leaves the queue of the re-analysis.
  const claimed = (await run(
    `UPDATE images SET ai_status = 'running' WHERE id = ? AND ai_status = 'ok'`,
    [row.image_id]
  )) as { rowCount?: number; rowsAffected?: number };

  if ((claimed.rowCount ?? claimed.rowsAffected ?? 0) === 0) {
    await run(`DELETE FROM ai_reanalysis_queue WHERE image_id = ?`, [row.image_id]);
    return null;
  }

  await run(`DELETE FROM ai_reanalysis_queue WHERE image_id = ?`, [row.image_id]);

  return {
    imageId: Number(row.image_id),
    folderId: Number(row.folder_id),
    absolutePath: row.absolute_path,
    mtimeMs: Number(row.mtime_ms),
    contextId: row.context_id === null || row.context_id === undefined ? null : Number(row.context_id)
  };
}
