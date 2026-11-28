/**
 * The reconciler — the part of the queue that keeps up with the library.
 *
 * The worker pulls videos that are marked `pending`. The question nobody was
 * asking was *which videos of this library have never been analysed*, so the
 * moment the queue drained the system went idle for good: new videos were
 * indexed, nobody queued them, and every signal said everything was fine.
 *
 * The reconciler asks that question. A sweep looks at the library, finds the
 * videos that need an analysis and are not in the queue, and puts a bounded
 * batch of them in it. It is the safety net under the `video.indexed` hook:
 * whatever the hook missed — the plugin was down, the process restarted
 * mid-scan, the file arrived from another plugin — the next sweep finds it.
 *
 * Two properties make it safe to run unattended:
 *
 *   - **It is derived, not remembered.** The sweep looks at the state of the
 *     library, not at a cursor, so it can be run twice, restarted, or run
 *     after a crash without doing anything twice or forgetting anything.
 *   - **It is bounded.** The batch size is the throttle: a library that grew
 *     while nothing was listening is worked off at a steady rate instead of
 *     turning into a spike.
 *
 * The decisions are separated from the database so they can be reasoned
 * about (and tested) on their own.
 */

import type { AiQueueMode, AiQueuePolicy } from "./config.js";
import {
  countFoldersNeedingAnalysis,
  getAnalysisBacklog,
  markRetryableFailedPending,
  markUnanalysedPending,
  type AnalysisBacklog,
} from "./storage.js";

/** What one sweep decided to do. */
export interface ReconcilePlan {
  /** How many videos nobody has analysed yet. */
  unanalysed: number;
  /** How many of them this sweep may queue. */
  queueUnanalysed: number;
  /** How many failed videos are due for another attempt. */
  retryableFailed: number;
  /** How many of them this sweep may queue. */
  queueRetries: number;
  /** True when the policy says nothing is queued automatically. */
  manual: boolean;
}

/**
 * Decide what a sweep should do.
 *
 * In the manual mode nothing is queued: the operator asks, per video or per
 * folder. The sweep still runs, because it is what *reports* the backlog —
 * and a backlog nobody is told about is a backlog that grows silently.
 */
export function planReconcile(
  policy: AiQueuePolicy,
  backlog: Pick<AnalysisBacklog, "unanalysed" | "retryableFailed">,
): ReconcilePlan {
  const manual = policy.mode === "manual";
  if (manual) {
    return {
      unanalysed: backlog.unanalysed,
      queueUnanalysed: 0,
      retryableFailed: backlog.retryableFailed,
      queueRetries: 0,
      manual: true,
    };
  }

  // The retries come first: a video that failed once and is due again is
  // closer to being analysed than a video nobody has looked at.
  const queueRetries = Math.min(policy.reconcileBatchSize, backlog.retryableFailed);
  const queueUnanalysed = Math.min(
    Math.max(0, policy.reconcileBatchSize - queueRetries),
    backlog.unanalysed,
  );

  return {
    unanalysed: backlog.unanalysed,
    queueUnanalysed,
    retryableFailed: backlog.retryableFailed,
    queueRetries,
    manual: false,
  };
}

/**
 * When a video may be tried again, after it has failed.
 *
 * The backoff is a ladder: the first failure waits a little, the second
 * waits longer, and the last entry is used for every attempt beyond it.
 * A video that has run out of attempts is parked — it gets no next attempt
 * at all, and waits for a human.
 */
export function nextAttemptAt(
  attempts: number,
  policy: Pick<AiQueuePolicy, "maxAttempts" | "retryBackoffMinutes">,
  now: Date = new Date(),
): string | null {
  if (attempts >= policy.maxAttempts) return null;

  const ladder = policy.retryBackoffMinutes;
  if (ladder.length === 0) return null;

  const index = Math.min(Math.max(0, attempts - 1), ladder.length - 1);
  const waitMinutes = ladder[index];
  return new Date(now.getTime() + waitMinutes * 60_000).toISOString();
}

/** What a sweep did. */
export interface ReconcileOutcome extends ReconcilePlan {
  /** How many videos were actually put in the queue. */
  queued: number;
  /** How many folders hold videos that still need an analysis. */
  foldersNeedingAnalysis: number;
  /** When the sweep ran. */
  ranAt: string;
  /** Why nothing was queued, when nothing was. */
  reason: string | null;
}

/**
 * Run one sweep.
 *
 * It never throws: a sweep that fails is a sweep that did nothing, and the
 * next one will try again. The error is reported in the outcome instead.
 */
export async function reconcileOnce(
  policy: AiQueuePolicy,
  options: { now?: Date } = {},
): Promise<ReconcileOutcome> {
  const now = options.now ?? new Date();
  const ranAt = now.toISOString();

  try {
    const backlog = await getAnalysisBacklog({
      maxAttempts: policy.maxAttempts,
      now,
    });
    const plan = planReconcile(policy, backlog);

    let queued = 0;
    if (!plan.manual) {
      queued += await markRetryableFailedPending(
        plan.queueRetries,
        policy.maxAttempts,
        now,
      );
      queued += await markUnanalysedPending(plan.queueUnanalysed);
    }

    const foldersNeedingAnalysis = await countFoldersNeedingAnalysis();

    return {
      ...plan,
      queued,
      foldersNeedingAnalysis,
      ranAt,
      reason: plan.manual
        ? `the queue is in manual mode: ${plan.unanalysed} video(s) have never been analysed and ${plan.retryableFailed} failure(s) are waiting for a retry`
        : null,
    };
  } catch (e) {
    return {
      unanalysed: 0,
      queueUnanalysed: 0,
      retryableFailed: 0,
      queueRetries: 0,
      manual: policy.mode === "manual",
      queued: 0,
      foldersNeedingAnalysis: 0,
      ranAt,
      reason: `the sweep failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * The whole library at once.
 *
 * This is what the operator asks for when they press the button: every
 * video that needs an analysis goes into the queue, in batches, until there
 * is nothing left. It is the manual counterpart of the sweep, and it is the
 * way out of a backlog that grew while the queue was idle.
 */
export async function backfillLibrary(
  policy: AiQueuePolicy,
  options: { now?: Date } = {},
): Promise<{ foldersScanned: number; videosQueued: number }> {
  const now = options.now ?? new Date();
  const foldersScanned = await countFoldersNeedingAnalysis();

  let videosQueued = 0;
  // The batches are bounded so a huge library does not turn into one huge
  // statement; the loop ends when a batch comes back short.
  for (;;) {
    const retried = await markRetryableFailedPending(
      policy.reconcileBatchSize,
      policy.maxAttempts,
      now,
    );
    const queued = await markUnanalysedPending(policy.reconcileBatchSize);
    videosQueued += retried + queued;
    if (queued + retried < policy.reconcileBatchSize) break;
  }

  return { foldersScanned, videosQueued };
}

/**
 * Whether the queue is allowed to queue anything by itself.
 *
 * The manual mode is the only one that says no.
 */
export function queueIsAutomatic(mode: AiQueueMode): boolean {
  return mode !== "manual";
}
