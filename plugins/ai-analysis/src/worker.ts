/**
 * Background worker — pulls pending videos and analyzes them.
 *
 * Singleton: started once at boot, runs forever, processes one video at a time
 * to avoid hammering the GPU box.
 *
 * Backpressure: if the ai-gateway / LiteLLM is down, we sleep and retry; we
 * don't drop work. Statuses stay "pending" so the queue is recoverable.
 *
 * Rate-limit handling: if a request comes back with HTTP 429 (or a
 * transient upstream saturation), the worker pauses until the Retry-After
 * window expires, then resumes automatically. No status loss.
 *
 * Upstream-fault handling: if the upstream is unusable (expired key, DNS
 * failure, gateway 5xx) the worker pauses for good — only an operator can
 * resume it — and the video in flight goes back to 'pending'. Marking it
 * 'failed' would burn the whole library while the key is broken.
 *
 * Operator control: POST /pause stops the worker from claiming new work,
 * POST /resume starts it again. The state is observable via GET /status.
 *
 * The queue's policy lives in the configuration (config.queue), not in the
 * environment: the mode decides whether a video is queued when it is
 * indexed, and the reconciler keeps the queue in step with the library
 * whatever the mode does. See reconciler.ts.
 */

import { setTimeout as sleep } from "node:timers/promises";

import type { IndexedVideoAsset, PluginContext } from "../../../server/dist/plugins/types.js";
import {
  recordAiPause,
  recordAiReconciled,
  setAiBacklog,
  setAiConcurrency,
  setAiQueueDepth
} from "../../../server/dist/observability/telemetry.js";
import { recordPlanState } from "../../../server/dist/observability/plan-metrics.js";
import { analyzeVideo } from "./analyzer.js";
import {
  getRecanonicalizationState,
  runRecanonicalizationSweep
} from "./canonicalize.js";
import { readAiConfig } from "./configStore.js";
import { RateLimitedError, UpstreamUnavailableError } from "./lib/litellm-client.js";
import { countDomains } from "./storage.js";
import { getCachedUsageStatus, type UsageStatus } from "./usage.js";
import {
  evaluateSmartUsage,
  poolReading,
  seedPlanHistory,
  type SmartProviderState
} from "./lib/smart-usage.js";
import {
  backfillLibrary,
  nextAttemptAt,
  queueIsAutomatic,
  reconcileOnce,
  type ReconcileOutcome
} from "./reconciler.js";
import {
  claimNextPending,
  countPendingAnalyses,
  getCachedAnalysisBacklog,
  loadPlanReadings,
  prunePlanReadings,
  recordPlanReading,
  getStatusSummary,
  markFailed,
  markPendingIfFresh,
  markRunning,
  recordAttempt,
  reclaimStuckVideos,
  resetToPending,
  type AnalysisBacklog
} from "./storage.js";

const POLL_INTERVAL_MS = 5_000;
const RETRY_DELAY_MS = 30_000;

/**
 * How often the queue depth is read from the database, in milliseconds.
 *
 * The count is not cheap on a big library - it is a scan over every pending
 * video - so it is read every few minutes instead of on every tick. A queue
 * depth that is five minutes old is still worth more than no queue depth.
 */
const QUEUE_DEPTH_REFRESH_MS = 300_000;

let queue: IndexedVideoAsset[] = [];
let draining = false;

/**
 * The provider the vision stage spends from.
 *
 * The worker refreshes it from the configuration on every tick, so the
 * telemetry can name the provider that caused a pause instead of saying
 * "unknown".
 */
let activeProviderId: string | null = null;

/** When the queue depth was last read from the database. */
let lastQueueDepthRead = 0;

/**
 * How far back the readings of a plan are looked for.
 *
 * It has to cover the plan's longest window, so the rate can be measured
 * over a whole stretch of it.
 */
const PLAN_HISTORY_MS = 8 * 24 * 3_600_000;

/**
 * How often the readings that are too old are forgotten.
 */
const PLAN_PRUNE_MS = 3_600_000;

/**
 * The providers whose plan history has already been brought back from the
 * database.
 *
 * The readings outlive the process, so the rate the plan is being spent at
 * does not have to be measured from scratch after every restart.
 */
const planHistorySeeded = new Set<string>();

/**
 * When the plan was last read, per provider.
 *
 * The pool is read every couple of minutes and cached in between, so the
 * worker sees the same reading many times. Only the new ones are kept:
 * the readings are the history the rate is measured against, and filling it
 * with copies of the same reading would say nothing.
 */
const lastPlanReadAt = new Map<string, number>();

/** When the readings that are too old were last forgotten. */
let lastPlanPrune = 0;
let timer: NodeJS.Timeout | null = null;
let log: PluginContext["log"] = ((msg) => console.log(`[ai-analysis] ${msg}`));

/**
 * The plugin's context, kept so the queue's policy can be applied at any
 * moment: the hook is subscribed when the policy says the queue is
 * automatic, and unsubscribed when it says it is not.
 */
let pluginCtx: PluginContext | null = null;

/**
 * The handler subscribed to `video.indexed`, when the queue is automatic.
 *
 * It is kept so it can be taken off again: the policy is a setting, and a
 * setting that is turned off has to take effect without a restart.
 */
let indexedHook: ((asset: IndexedVideoAsset) => void) | null = null;

/** When the library was last reconciled with the queue. */
let lastReconcileAt = 0;

/**
 * True while a sweep is running.
 *
 * Two sweeps at once would pick the same videos and block each other on the
 * rows they both want — the boot sweep and the timer's first sweep used to
 * overlap exactly that way.
 */
let reconciling = false;

/** What the last sweep did. */
let lastReconcile: ReconcileOutcome | null = null;

/** When the idle warning was last said, so it is not repeated every sweep. */
let lastIdleWarningAt = 0;

/** The idle warning that was last said, so a changed one is said again. */
let lastIdleWarning: string | null = null;

/**
 * How long the idle warning waits before it is said again.
 *
 * The warning is the one that would have caught the queue going idle with a
 * backlog behind it. It is said when it changes and at most once an hour
 * otherwise.
 */
const IDLE_WARNING_INTERVAL_MS = 60 * 60_000;

/**
 * When non-null, the worker pauses processing until this timestamp. Set by
 * the analyzer when it sees a 429 / Retry-After from the upstream. Cleared
 * implicitly when the tick runs after the deadline.
 */
let rateLimitedUntil: number | null = null;
/** Retry-After seconds from the most recent 429 response (informational). */
let lastRetryAfterSec: number | null = null;

/** Operator-driven pause (POST /pause). Lifts only on POST /resume. */
let manualPaused = false;
/** Optional operator-supplied explanation, shown in the status UI. */
let manualReason: string | null = null;
/**
 * Auto-pause after an upstream fault (expired key, unreachable gateway).
 *
 * The pause is indefinite on purpose: an expired API key can only be fixed
 * by a human, so we stop making requests entirely until an operator resumes
 * the queue. Every resume attempt costs exactly one upstream request, so
 * repeated failures can never hot-loop.
 */
let upstreamPaused = false;
/** The last upstream error seen — surfaced in GET /status. */
let upstreamError: string | null = null;
/** Epoch ms of the current pause (informational). */
let pausedAt: number | null = null;
/** The video currently being analysed — excluded from the reclaim sweep. */
/**
 * The videos being worked on right now.
 *
 * There can be more than one: how many depends on the room the plan
 * leaves. The reclaim sweep must not reset a video that is being worked
 * on, so it needs to know all of them.
 */
const inFlightImageIds = new Set<number>();
/**
 * The usage limit that stopped the queue, if any.
 *
 * Unlike the upstream fault, this lifts by itself: the window resets and the
 * budget is available again, so the queue resumes without an operator.
 */
let usagePause: UsageStatus | null = null;
/**
 * The shared plan that stopped the queue, if any.
 *
 * The plan may be in use by somebody else — a person's editor assistant, for
 * instance. The plan says so, and the queue gets out of the way until the
 * pool is free again or the window rolls over.
 */
let smartPause: SmartProviderState | null = null;
/** What the smart mode says about every provider, for the API. */
let smartStates = new Map<string, SmartProviderState>();
/**
 * The cooldown after a transient upstream fault.
 *
 * A spent credit or an unreachable gateway is not a broken configuration:
 * both come back on their own. The queue waits instead of stopping, and the
 * wait grows with every consecutive failure — a long outage is met with one
 * request an hour, not one a minute.
 */
let quotaPausedUntil: number | null = null;
/** Consecutive transient failures — the index into the cooldown ladder. */
let quotaAttempts = 0;

/**
 * How long to wait after a transient upstream fault, in minutes.
 *
 * The ladder grows so a long outage is not met with a request every minute,
 * and stops at an hour: long enough to be cheap, short enough that the
 * queue picks up promptly once the credit is back.
 */
const QUOTA_COOLDOWN_MINUTES = [1, 2, 5, 10, 30, 60];
/**
 * The domain count at the last re-check sweep.
 *
 * The sweep only matters when the taxonomy has grown, so it is skipped when
 * the count has not moved.
 */
let domainsAtLastSweep = 0;
/** True while a re-check sweep is running. */
let recanonicalizationRunning = false;

/** When the sweep was last considered. */
let lastRecanonicalizationCheck = 0;

/** How often the sweep is considered at all. */
const RECANONICALIZATION_CHECK_MS = 5 * 60_000;

/** Why the queue is paused. */
export type PauseCause =
  | "manual"
  | "upstream"
  | "rate_limit"
  | "usage_limit"
  | "upstream_quota"
  | "shared_plan";

/** Observable pause state, rendered by the client and returned by GET /status. */
export interface WorkerPauseState {
  /** True while the worker claims nothing new. */
  paused: boolean;
  /** What caused the pause; null when the worker is running. */
  cause: PauseCause | null;
  /** Human-readable explanation of the pause. */
  message: string | null;
  /** The last upstream error observed (kept for diagnostics). */
  upstreamError: string | null;
  /** ISO timestamp when the pause lifts by itself; null = operator must resume. */
  resumeAt: string | null;
  /** True when only POST /resume can lift the pause. */
  requiresAction: boolean;
  /** ISO timestamp of the current pause. */
  pausedAt: string | null;
  /** The usage status that caused a usage_limit pause. */
  usage: UsageStatus | null;
  /** The shared plan that caused a shared_plan pause. */
  sharedPlan: SmartProviderState | null;
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** True while the worker must not claim any new video. */
function isPaused(): boolean {
  return (
    manualPaused ||
    upstreamPaused ||
    quotaPausedUntil !== null ||
    usagePause !== null ||
    smartPause !== null ||
    (rateLimitedUntil !== null && Date.now() < rateLimitedUntil)
  );
}

/** A one-line explanation of why the shared plan stopped the queue. */
function sharedPlanMessage(state: SmartProviderState): string {
  if (state.contended) {
    return (
      `somebody else is using the "${state.label}" plan — the queue yields ` +
      `until the plan is free again`
    );
  }
  return (
    `the "${state.label}" plan's share is used up — the queue waits for the ` +
    `window to roll over`
  );
}

/**
 * A one-line explanation of why the plan's own wall stopped the queue.
 *
 * The number is the plan's own: how much of the window is left, as it
 * publishes it.
 */
function poolSpentMessage(state: SmartProviderState): string {
  const left = state.poolRemainingPercent;
  const remaining = left === null ? "" : ` (${left}% left)`;
  return (
    `the "${state.label}" plan has no room left${remaining} — the queue waits ` +
    `for the window to roll over`
  );
}

/** A one-line explanation of which budget stopped the queue. */
function usageMessage(status: UsageStatus): string {
  const provider = status.providers.find((entry) => entry.blocked);
  const window = provider?.windows.find((entry) => entry.overThreshold);
  if (!provider || !window) return "the usage limit was reached";
  return (
    `the ${window.hours}h usage limit of "${provider.label}" was reached ` +
    `(${Math.round(window.percent)}% of its budget)`
  );
}

/** The current pause state, in the shape the API exposes. */
export function getPauseState(): WorkerPauseState {
  if (smartPause !== null) {
    return {
      paused: true,
      // The plan being spent and the plan being shared are different causes.
      cause: smartPause.blocked ? "usage_limit" : "shared_plan",
      message: smartPause.blocked
        ? poolSpentMessage(smartPause)
        : sharedPlanMessage(smartPause),
      upstreamError,
      resumeAt: smartPause.resetsAt,
      // The pool frees itself: the other user stops, or the window rolls
      // over. No operator needed.
      requiresAction: false,
      pausedAt: isoOrNull(pausedAt),
      usage: null,
      sharedPlan: smartPause
    };
  }
  if (usagePause !== null) {
    return {
      paused: true,
      cause: "usage_limit",
      message: usageMessage(usagePause),
      upstreamError,
      resumeAt:
        usagePause.providers.find((entry) => entry.blocked)?.blockedUntil ?? null,
      // The window resets on its own — no operator needed.
      requiresAction: false,
      pausedAt: isoOrNull(pausedAt),
      usage: usagePause,
      sharedPlan: null
    };
  }
  if (quotaPausedUntil !== null) {
    return {
      paused: true,
      cause: "upstream_quota",
      message:
        upstreamError ??
        "the upstream's credit or allowance ran out — the queue retries on its own",
      upstreamError,
      resumeAt: new Date(quotaPausedUntil).toISOString(),
      // The cooldown lifts by itself; no operator needed.
      requiresAction: false,
      pausedAt: isoOrNull(pausedAt),
      usage: usagePause,
      sharedPlan: null
    };
  }
  if (manualPaused) {
    return {
      paused: true,
      cause: "manual",
      message: manualReason ?? "paused by operator",
      upstreamError,
      resumeAt: null,
      requiresAction: true,
      pausedAt: isoOrNull(pausedAt),
      usage: usagePause,
      sharedPlan: null
    };
  }
  if (upstreamPaused) {
    return {
      paused: true,
      cause: "upstream",
      message: upstreamError ?? "the upstream AI service is unavailable",
      upstreamError,
      resumeAt: null,
      requiresAction: true,
      pausedAt: isoOrNull(pausedAt),
      usage: usagePause,
      sharedPlan: null
    };
  }
  if (rateLimitedUntil !== null && Date.now() < rateLimitedUntil) {
    return {
      paused: true,
      cause: "rate_limit",
      message: `upstream rate-limited (retry-after=${lastRetryAfterSec ?? "?"}s)`,
      upstreamError,
      resumeAt: isoOrNull(rateLimitedUntil),
      requiresAction: false,
      pausedAt: isoOrNull(pausedAt),
      usage: usagePause,
      sharedPlan: null
    };
  }
  return {
    paused: false,
    cause: null,
    message: null,
    upstreamError,
    resumeAt: null,
    requiresAction: false,
    pausedAt: null,
    usage: usagePause,
    sharedPlan: null
  };
}

/** Operator pause: the worker stops claiming new work. */
export function pauseWorker(reason?: string): WorkerPauseState {
  const wasPaused = isPaused();
  manualPaused = true;
  manualReason = reason && reason.trim() ? reason.trim().slice(0, 200) : null;
  if (!wasPaused) {
    pausedAt = Date.now();
    recordAiPause({ providerId: null, cause: "manual" });
    log(`paused by operator${manualReason ? `: ${manualReason}` : ""}`);
  }
  return getPauseState();
}

/**
 * Operator resume: clear every pause and pick the queue back up.
 *
 * Reclaims videos a crash (or the old upstream-failure bug) left behind, so
 * they get retried instead of sitting in 'running'/'failed' forever.
 */
export function resumeWorker(): WorkerPauseState {
  const wasPaused = isPaused();
  manualPaused = false;
  manualReason = null;
  upstreamPaused = false;
  quotaPausedUntil = null;
  quotaAttempts = 0;
  smartPause = null;
  rateLimitedUntil = null;
  lastRetryAfterSec = null;
  pausedAt = null;
  if (wasPaused) log("resumed by operator");
  void reclaimStuckWork();
  void tick();
  return getPauseState();
}

/** Reclaim orphaned rows; failures are logged, never fatal. */
async function reclaimStuckWork(): Promise<void> {
  try {
    const reclaimed = await reclaimStuckVideos([...inFlightImageIds]);
    if (reclaimed.running > 0 || reclaimed.upstreamFailed > 0) {
      log(
        `reclaimed ${reclaimed.running} orphaned running video(s) and ${reclaimed.upstreamFailed} upstream-failed video(s) — back to pending`,
      );
    }
  } catch (e) {
    log(`reclaim failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Called by the video.indexed hook. Just enqueues; the worker pulls from DB too. */
export function enqueueAnalysis(asset: IndexedVideoAsset): void {
  log(`enqueue: ${asset.relativePath} (id=${asset.imageId})`);
  void markPendingIfFresh(asset.imageId, asset.mtimeMs).then((queued) => {
    if (queued) log(`marked pending: id=${asset.imageId}`);
  });
  // The worker loop checks the DB, so we don't need to keep an in-memory queue
  // — but we keep one for fast pickup on first iteration.
  queue.push(asset);
  if (timer === null) {
    // Start the loop on first enqueue.
    timer = setInterval(tick, POLL_INTERVAL_MS);
    void tick();
  }
}

export function startBackgroundWorker(ctx: PluginContext): void {
  log = ctx.log;
  pluginCtx = ctx;
  if (timer === null) {
    timer = setInterval(tick, POLL_INTERVAL_MS);
    void tick();
  }

  // A crashed worker leaves rows in 'running', and the old upstream-failure
  // bug left rows in 'failed' that were never the video's fault. Reclaim
  // them once at boot so they get retried instead of stranded.
  void reclaimStuckWork();

  // The policy decides whether the hook is subscribed at all.
  void applyQueuePolicy();

  // The first sweep: the library is reconciled with the queue, so whatever
  // was indexed while nothing was listening is picked up. In the backfill
  // mode the whole library is swept at once — that is what the mode means.
  void runBootReconcile();
}

/**
 * The sweep that runs at boot.
 *
 * The backfill mode sweeps the whole library; the other modes sweep a batch
 * and let the timer do the rest.
 */
async function runBootReconcile(): Promise<void> {
  try {
    const config = await readAiConfig();
    // The clock starts here, so the timer's first sweep does not come right
    // after the boot one.
    lastReconcileAt = Date.now();

    if (config.queue.mode !== "backfill") {
      await runReconcile("boot");
      return;
    }

    const result = await backfillLibrary(config.queue);
    log(`backfill: ${result.videosQueued} video(s) queued across ${result.foldersScanned} folder(s)`);
    if (result.videosQueued > 0) recordAiReconciled(result.videosQueued);
    await runReconcile("boot");
  } catch (e) {
    log(`the backfill failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Apply the queue's policy.
 *
 * The mode is a setting, not a constant: turning it off has to take effect
 * without a restart, so the hook is taken off when the policy says the
 * queue is manual.
 */
export async function applyQueuePolicy(): Promise<void> {
  try {
    const config = await readAiConfig();
    const mode = config.queue.mode;
    const wantsHook = queueIsAutomatic(mode);

    if (wantsHook && indexedHook === null) {
      const handler = (asset: IndexedVideoAsset): void => {
        void enqueueAnalysis(asset);
      };
      indexedHook = handler;
      pluginCtx?.hooks.on("video.indexed", handler);
      log(`the queue is in "${mode}" mode — a video is queued when it is indexed`);
      return;
    }

    if (!wantsHook && indexedHook !== null) {
      const handler = indexedHook;
      indexedHook = null;
      pluginCtx?.hooks.off("video.indexed", handler);
      log(`the queue is in "${mode}" mode — nothing is queued automatically`);
      return;
    }

    log(`the queue is in "${mode}" mode`);
  } catch (e) {
    log(`the queue policy could not be applied: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Run one sweep of the library.
 *
 * The sweep is the safety net under the hook: it finds the videos that
 * were indexed while nothing was listening and puts them in the queue.
 */
async function runReconcile(why: string): Promise<void> {
  if (reconciling) {
    // A sweep is already running. It is doing the same work, so this one
    // has nothing to add.
    return;
  }
  reconciling = true;
  try {
    const config = await readAiConfig();
    const outcome = await reconcileOnce(config.queue);
    lastReconcile = outcome;

    if (outcome.queued > 0) {
      recordAiReconciled(outcome.queued);
      log(
        `reconciled (${why}): ${outcome.queued} video(s) queued — ` +
          `${outcome.unanalysed} still unanalysed, ${outcome.retryableFailed} failure(s) due`
      );
    }

    await publishBacklog(config.queue.maxAttempts);

    // The warning that would have caught the queue going idle with a
    // backlog behind it.
    if (outcome.manual && outcome.unanalysed > 0) {
      const warning = `the queue is idle in manual mode: ${outcome.unanalysed} video(s) have never been analysed and ${outcome.retryableFailed} failure(s) are waiting for a retry`;
      const now = Date.now();
      if (warning !== lastIdleWarning || now - lastIdleWarningAt > IDLE_WARNING_INTERVAL_MS) {
        lastIdleWarning = warning;
        lastIdleWarningAt = now;
        log(warning);
      }
    } else if (!outcome.manual) {
      lastIdleWarning = null;
    }
  } catch (e) {
    log(`the reconcile failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    reconciling = false;
  }
}

/**
 * Run a sweep when it is due.
 *
 * The interval comes from the policy, so the operator can make the queue
 * follow the library more or less closely.
 */
async function maybeReconcile(): Promise<void> {
  try {
    const config = await readAiConfig();
    const intervalMs = Math.max(1, config.queue.reconcileIntervalMinutes) * 60_000;
    if (Date.now() - lastReconcileAt < intervalMs) return;
    // The clock starts when the sweep starts, so a slow sweep does not make
    // the next one come immediately after it.
    lastReconcileAt = Date.now();
    await runReconcile("timer");
  } catch (e) {
    log(`the reconcile could not be scheduled: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Publish the backlog, so the dashboard says what is waiting and not only
 * what the worker is about to do.
 */
async function publishBacklog(maxAttempts: number): Promise<AnalysisBacklog | null> {
  try {
    const backlog = await getCachedAnalysisBacklog({ maxAttempts });
    setAiBacklog(backlog.unanalysed, backlog.failed, backlog.pending);
    return backlog;
  } catch (e) {
    log(`the backlog could not be read: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * What the queue is doing, for the status endpoint.
 *
 * The backlog is the part that was missing: the queue depth says what the
 * worker is about to do, and this says what it is not going to do unless
 * something puts it in the queue.
 */
export interface QueueState {
  /** The policy in force. */
  mode: string;
  /** How many videos have never been analysed. */
  unanalysed: number;
  /** How many failed videos are due for another attempt. */
  retryableFailed: number;
  /** How many failed videos ran out of attempts. */
  parkedFailed: number;
  /** How many videos are waiting in the queue. */
  pending: number;
  /** When the oldest unanalysed video was indexed. */
  oldestUnanalysedAt: string | null;
  /** When the last sweep ran, and what it did. */
  lastReconcile: { ranAt: string; queued: number; reason: string | null } | null;
  /** True while the policy says nothing is queued automatically. */
  manual: boolean;
}

export async function getQueueState(): Promise<QueueState> {
  const config = await readAiConfig();
  const backlog = await getCachedAnalysisBacklog({ maxAttempts: config.queue.maxAttempts });
  return {
    mode: config.queue.mode,
    unanalysed: backlog.unanalysed,
    retryableFailed: backlog.retryableFailed,
    parkedFailed: backlog.parkedFailed,
    pending: backlog.pending,
    oldestUnanalysedAt: backlog.oldestUnanalysedAt,
    lastReconcile: lastReconcile
      ? { ranAt: lastReconcile.ranAt, queued: lastReconcile.queued, reason: lastReconcile.reason }
      : null,
    manual: config.queue.mode === "manual"
  };
}

/** Module exports so other plugins / the server can read rate-limit state. */
/**
 * What the smart mode says about every provider that uses it.
 *
 * The API hands this to the browser so the settings page can show the plan's
 * state — how much of it is used, how much of that is ours, and whether
 * somebody else is in the pool.
 */
export function getSmartStates(): SmartProviderState[] {
  return [...smartStates.values()];
}

export function getRateLimitState(): { limitedUntil: number | null; retryAfterSec: number | null } {
  return { limitedUntil: rateLimitedUntil, retryAfterSec: lastRetryAfterSec };
}

/** Called by the analyzer when it detects a 429. Pauses the worker. */
export function noteRateLimited(retryAfterSec: number): void {
  // Add 1s cushion to avoid re-hitting the same instant.
  if (!isPaused()) pausedAt = Date.now();
  rateLimitedUntil = Date.now() + Math.max(1, retryAfterSec) * 1000 + 1000;
  lastRetryAfterSec = retryAfterSec;
  recordAiPause({ providerId: activeProviderId, cause: "rate_limit" });

  // The provider is saying no. Half the pace, straight away, and the
  // queue will creep back up if it keeps saying yes.
  //
  // Unless the last review found that the limit belongs to the other
  // user: then the queue keeps its pace, because slowing down would not
  // change anything - the plan would keep filling up all the same.
  if (rateLimitIsOurs) {
    rateLimitWorkers = Math.max(1, Math.floor(rateLimitWorkers / 2));
  }
  lastRateLimitRecovery = Date.now();

  // Remember what the plan was doing when it happened: if it keeps
  // draining at the same speed after we slow down, the limit was not ours.
  rateLimitSuspect = {
    drainAt429: currentDrainPointsPerHour(),
    workersAt429: rateLimitWorkers * 2,
    at: Date.now()
  };

  log(
    `rate-limited upstream: pausing until ${new Date(rateLimitedUntil).toISOString()} ` +
    `(retry-after=${retryAfterSec}s) — down to ${rateLimitWorkers} video(s) at a time`
  );
}

/**
 * Called by the analyzer when the upstream is unusable (expired key, DNS
 * failure, gateway 5xx).
 *
 * The video goes back to 'pending' — the upstream is broken, the video is
 * fine — and the queue pauses until an operator resumes it. Without this the
 * worker would walk the whole library marking every video failed.
 */
export async function noteUpstreamUnavailable(err: UpstreamUnavailableError, imageId: number): Promise<void> {
  await resetToPending(imageId);

  // A quota or an unreachable service comes back on its own: the credit is
  // topped up, the gateway restarts, the DNS catches up. The queue waits
  // instead of stopping, and the wait grows with every consecutive failure.
  if (err.kind === "quota" || err.kind === "unreachable") {
    const minutes =
      QUOTA_COOLDOWN_MINUTES[
        Math.min(quotaAttempts, QUOTA_COOLDOWN_MINUTES.length - 1)
      ];
    quotaAttempts += 1;
    quotaPausedUntil = Date.now() + minutes * 60_000;
    upstreamError = err.message;
    if (!manualPaused) pausedAt = Date.now();
    recordAiPause({ providerId: activeProviderId, cause: "upstream_quota" });
    log(
      `upstream ${err.kind} — waiting ${minutes} min before retrying, id=${imageId} back to pending`
    );
    return;
  }

  // A bad key or a missing model only a human can fix.
  const wasPaused = upstreamPaused;
  upstreamPaused = true;
  upstreamError = err.message;
  recordAiPause({ providerId: activeProviderId, cause: "upstream" });
  if (!wasPaused && !manualPaused) pausedAt = Date.now();
  log(`upstream unavailable — queue paused, id=${imageId} back to pending: ${err.message}`);
  log("fix the model/API key, then resume the queue with POST /api/plugins/ai-analysis/resume");
}

/**
 * Publishes how much work is waiting.
 *
 * The count comes from the database, where the real queue lives. The
 * in-memory list is only the fast path for the videos that were just
 * indexed, and it is empty most of the time.
 */
async function refreshQueueDepth(): Promise<void> {
  const now = Date.now();

  if (now - lastQueueDepthRead < QUEUE_DEPTH_REFRESH_MS) {
    return;
  }

  lastQueueDepthRead = now;

  try {
    setAiQueueDepth(await countPendingAnalyses());
  } catch (e) {
    console.error(
      '[ai-analysis] could not read the queue depth:',
      e instanceof Error ? e.message : String(e)
    );
  }

  // The backlog goes with it: the queue depth says what the worker is about
  // to do, and the backlog says what it is not going to do. Both are worth
  // having on the dashboard — a queue that is idle with a backlog behind it
  // is a queue that stopped without anybody noticing.
  try {
    const config = await readAiConfig();
    await publishBacklog(config.queue.maxAttempts);
  } catch (e) {
    console.error(
      '[ai-analysis] could not read the backlog:',
      e instanceof Error ? e.message : String(e)
    );
  }
}

/**
 * Stop the queue when a usage limit has been reached.
 *
 * The pause lifts by itself: the window resets, the budget is available
 * again, and the next tick carries on. Nothing is lost — the videos stay
 * `pending` and are picked up afterwards.
 */
async function applyUsageLimit(): Promise<void> {
  const config = await readAiConfig();

  // Refreshed here because this runs on every tick, before anything can
  // pause the queue.
  activeProviderId = config.stages.vision.providerId || null;

  // A provider in smart mode whose pool can be read is governed by the
  // pool: the plan's own wall is the limit, and the operator's budget is
  // not — the plan knows nothing about a number that was typed here.
  //
  // The typed windows are only the fallback for a pool that could not be
  // read. Better than nothing while the server is unreachable, and it stops
  // being the limit as soon as the server answers again.
  const limited = config.providers.filter((provider) => {
    if (!provider.usageLimits.enabled) return false;
    if (provider.usageLimits.mode !== "smart") return true;
    if (provider.usageLimits.smart.ignoreHardWindows) return false;
    const pool = poolReading(provider.id);
    return !(pool && pool.ok);
  });
  if (limited.length === 0) {
    usagePause = null;
    return;
  }

  const status = await getCachedUsageStatus(config.providers);
  if (!status.blocked) {
    if (usagePause !== null) {
      log("usage limit no longer reached — the queue carries on");
    }
    usagePause = null;
    return;
  }

  const blocking = status.providers.find((provider) => provider.blocked);
  if (usagePause?.providers.find((entry) => entry.blocked)?.providerId !== blocking?.providerId) {
    log(`usage limit reached: ${usageMessage(status)}`);
  }
  // Only the start of the pause is counted. The tick repeats every few
  // seconds, and a pause that is still on must not be counted again and
  // again.
  if (usagePause === null) {
    recordAiPause({ providerId: blocking?.providerId ?? null, cause: "usage_limit" });
  }
  usagePause = status;
}

/**
 * Brings back the readings of a provider's plan that were taken before
 * this process started.
 */
async function seedPlanHistoryFromDatabase(providerId: string): Promise<void> {
  try {
    const readings = await loadPlanReadings(providerId, Date.now() - PLAN_HISTORY_MS);
    if (readings.length === 0) return;

    seedPlanHistory(
      providerId,
      readings.map((reading) => ({
        windowKind: reading.windowKind,
        windowStart: reading.windowStart,
        windowEnd: reading.windowEnd,
        remainingPercent: reading.remainingPercent,
        readAt: reading.readAt
      }))
    );

    log(`plan history restored: ${readings.length} reading(s) for ${providerId}`);
  } catch (e) {
    console.error(
      '[ai-analysis] could not restore the plan history:',
      e instanceof Error ? e.message : String(e)
    );
  }
}

/** Keeps the readings of a provider's plan, so the next process finds them. */
async function recordPlanWindows(state: SmartProviderState): Promise<void> {
  for (const window of state.windows) {
    try {
      await recordPlanReading({
        providerId: state.providerId,
        windowKind: window.kind,
        windowStart: window.startTime,
        windowEnd: window.endTime,
        remainingPercent: window.remainingPercent,
        readAt: Date.now()
      });
    } catch (e) {
      console.error(
        '[ai-analysis] could not keep the plan reading:',
        e instanceof Error ? e.message : String(e)
      );
      return;
    }
  }
}

/**
 * Stop the queue when the plan is shared with somebody else, or when the
 * plan has no room left.
 *
 * The plan says what everybody used. When the part that is not ours is more
 * than a rounding error, somebody else is in the pool, and the queue gets out
 * of the way: it stops claiming work and waits for the pool to be free again
 * or for the window to roll over.
 *
 * When the plan itself runs out of room, the queue stops too — but for a
 * different reason, and it says so: the plan's wall is not the same thing as
 * somebody else taking a share.
 *
 * The pause lifts by itself — the other user stops, or the window ends.
 */
async function applySharedPlan(): Promise<void> {
  const config = await readAiConfig();

  // The readings that belong to a window that has rolled over are of no
  // use, and the table would grow forever without this.
  if (Date.now() - lastPlanPrune > PLAN_PRUNE_MS) {
    lastPlanPrune = Date.now();
    try {
      await prunePlanReadings(Date.now() - PLAN_HISTORY_MS);
    } catch (e) {
      console.error(
        '[ai-analysis] could not prune the plan readings:',
        e instanceof Error ? e.message : String(e)
      );
    }
  }

  const shared = config.providers.filter(
    (provider) => provider.usageLimits.enabled && provider.usageLimits.mode === "smart"
  );
  if (shared.length === 0) {
    smartStates = new Map();
    smartPause = null;
    return;
  }

  const states = await evaluateSmartUsage(config.providers);
  smartStates = states;

  for (const state of states.values()) {
    // The first time a provider is seen, the readings that were taken
    // before this process started are brought back: the rate is measured
    // between two readings, and without them it has to be measured from
    // scratch, which takes the plan losing whole percentages.
    if (!planHistorySeeded.has(state.providerId)) {
      planHistorySeeded.add(state.providerId);
      await seedPlanHistoryFromDatabase(state.providerId);
    }

    // The plan is the limit the queue obeys, so its state is published as
    // telemetry: what is left of each window, how long it lasts at the
    // current rate, and whether somebody else is in the pool.
    recordPlanState({
      providerId: state.providerId,
      contended: state.contended,
      roomRatio: state.roomRatio,
      drainPointsPerHour: state.drainPointsPerHour,
      windows: state.windows.map((window) => ({
        kind: window.kind,
        remainingPercent: window.remainingPercent,
        hoursLeft: window.hoursLeft,
        rollsOverInSeconds: window.rollsOverInSeconds
      }))
    });

    // And it is kept, so the next process finds it. Only when the plan
    // was really read: the pool is cached for a couple of minutes, and
    // the worker sees the same reading many times in between.
    if (lastPlanReadAt.get(state.providerId) !== state.readAt) {
      lastPlanReadAt.set(state.providerId, state.readAt);
      await recordPlanWindows(state);
    }
  }

  // A shared pool is the more specific reason, so it wins over an exhausted
  // share.
  let blocking: SmartProviderState | null = null;
  for (const state of states.values()) {
    if (!state.contended && !state.blocked) continue;
    if (!blocking || (state.contended && !blocking.contended)) blocking = state;
  }

  if (!blocking) {
    if (smartPause !== null) {
      log("the plan is free again — the queue carries on");
    }
    smartPause = null;
    return;
  }

  // The plan being spent and the plan being shared are different causes,
  // and the operator has to be able to tell them apart.
  const cause: PauseCause = blocking.blocked ? "usage_limit" : "shared_plan";

  if (
    smartPause?.providerId !== blocking.providerId ||
    smartPause?.contended !== blocking.contended ||
    smartPause?.blocked !== blocking.blocked
  ) {
    log(blocking.blocked ? poolSpentMessage(blocking) : sharedPlanMessage(blocking));
  }
  // Only the start of the pause is counted, for the same reason as above.
  if (smartPause === null) {
    recordAiPause({ providerId: blocking.providerId, cause });
  }
  smartPause = blocking;
  if (!manualPaused) pausedAt = Date.now();
}

/**
 * Re-check the earlier posts once the queue has drained.
 *
 * The sweep is worth running when the taxonomy has grown: a domain proposed
 * after a post was analysed may fit it better than the one it was given. It is
 * a background concern, so it never blocks the queue and it is skipped while
 * the canonicalizer is off.
 */
async function maybeRunRecanonicalization(): Promise<void> {
  if (recanonicalizationRunning) return;

  // The tick comes round every few seconds now, and the sweep asks the
  // database for the domains. It is a background concern, so it does not
  // need to be asked more than once in a while.
  if (Date.now() - lastRecanonicalizationCheck < RECANONICALIZATION_CHECK_MS) {
    return;
  }
  lastRecanonicalizationCheck = Date.now();

  const config = await readAiConfig();
  if (!config.stages.canonicalizer.enabled || !config.stages.canonicalizer.url) {
    return;
  }

  const domains = await countDomains();
  if (domains === domainsAtLastSweep) return;

  recanonicalizationRunning = true;
  try {
    const result = await runRecanonicalizationSweep(200, config.stages.canonicalizer.verify);
    if (result.checked > 0) {
      domainsAtLastSweep = domains;
      log(`re-checked ${result.checked} post(s), ${result.moved} moved to a better domain`);
    }
  } finally {
    recanonicalizationRunning = false;
  }
}

/**
 * The most videos that may be worked on at the same time.
 *
 * The plan's room is what decides, and it is a moving target: the room
 * shrinks as the window is spent and grows again when it renews. The
 * number is therefore changed slowly, and only when the room has said
 * the same thing twice in a row, so the queue does not breathe in and out
 * with every reading.
 */
/**
 * The most videos that may be worked on at the same time.
 *
 * It can be raised or lowered with AI_ANALYSIS_MAX_PARALLEL.
 *
 * The default is six, and it is not a guess about the plan: the plan
 * leaves a margin of eighty or ninety, so it is not what limits the queue.
 * The analysis spends about six seconds of CPU (the frame and audio
 * extraction) and the rest waiting for the model, so six of them cost
 * about three cores of the six the machine has, and the CPU was sitting
 * at eighty-six per cent idle.
 */
function maxParallelAnalyses(): number {
  const configured = Number.parseInt(
    process.env.AI_ANALYSIS_MAX_PARALLEL ?? '',
    10
  );

  if (Number.isFinite(configured) && configured >= 1) {
    return Math.min(configured, 32);
  }

  return 6;
}

/**
 * How many readings have to agree before the number of workers changes.
 *
 * Three, because the room drifts: the plan's percentage moves by whole
 * points, so the ratio that comes out of it wanders around a boundary and
 * two readings were not enough to settle on a side of it.
 */
const PARALLEL_HYSTERESIS = 3;

/** The number of workers right now. */
let parallelAnalyses = 1;

/** The pace the provider is willing to give, before it says otherwise. */
const DEFAULT_PARALLEL = 10;

/**
 * The number of workers the provider is willing to give.
 *
 * The provider answers 429 when it is being pushed too hard, and it does
 * not publish the limit. So the queue learns it: every 429 halves the
 * number of workers, and every stretch without one lets it creep back up.
 * That is the same dance TCP does with its congestion window, and it finds
 * the pace the provider is willing to give.
 *
 * The plan's room is the ceiling; this is the pace under it.
 */
let rateLimitWorkers = DEFAULT_PARALLEL;

/** When the pace was last allowed to creep back up. */
let lastRateLimitRecovery = 0;

/**
 * What the queue suspects about the last rate limit.
 *
 * The subscription is often shared: the plan says what everybody used, and
 * the limit it enforces is the limit of the whole thing. So a 429 is not
 * necessarily ours - it can be the other user filling the plan while we
 * sit quietly. The queue notices by watching what happens to the plan's
 * drain after it slows down: if the plan keeps draining at the same speed,
 * it was not us, and slowing down achieves nothing but a smaller backlog.
 */
/**
 * Whether the rate limits are ours.
 *
 * It starts as true - the queue assumes it is pushing too hard - and the
 * review changes it: if the plan keeps draining at the same speed after
 * the queue slows down, the limit belongs to the other user, and backing
 * off again on every 429 would only shrink the backlog.
 */
let rateLimitIsOurs = true;

let rateLimitSuspect: {
  /** How fast the plan was being spent when the 429 arrived. */
  drainAt429: number | null;
  /** The pace we were running when it arrived. */
  workersAt429: number;
  /** When it arrived. */
  at: number;
} | null = null;

/** How long without a 429 it takes to try one more worker. */
const RATE_LIMIT_RECOVERY_MS = 5 * 60_000;

/** How long the queue waits before looking at what the plan did. */
const RATE_LIMIT_REVIEW_MS = 3 * 60_000;

/**
 * How much of the plan's drain has to be left for the rate limit to be
 * ours: if the plan is still being spent at more than this share of what
 * it was, the other user is filling it.
 */
const RATE_LIMIT_OTHER_USER_SHARE = 0.7;

/** How many readings in a row have said the same thing. */
let parallelAgreement = 0;

/** The number the readings last agreed on. */
let parallelCandidate = 1;

/**
 * The ratio below which the plan would be spent too fast.
 *
 * The long budget of the plan belongs mostly to whoever else is on it,
 * and what they spend is not ours to slow down. So the long window is
 * only a brake: it holds the queue back when the plan would be exhausted
 * at more than twice the pace its window allows.
 */
const BRAKE_RATIO = 0.5;

/**
 * How fast the plan is being spent right now, in percentage points an hour.
 *
 * It is the whole plan: ours and whoever else is on it.
 */
function currentDrainPointsPerHour(): number | null {
  for (const state of smartStates.values()) {
    if (state.drainPointsPerHour !== null) {
      return state.drainPointsPerHour;
    }
  }

  return null;
}

/**
 * Who the last rate limit belonged to.
 *
 * The plan is shared and the limit it enforces is the limit of the whole
 * thing, so a 429 is not necessarily ours. The queue slows down and then
 * looks at the plan: if the plan kept draining at the same speed, the
 * limit was not caused by us.
 *
 *   - `ours` — the plan drained more slowly once the queue slowed down
 *   - `theirs` — the plan drained at the same speed: somebody else is
 *     filling it, and slowing down achieves nothing
 *   - `unknown` — there was nothing to compare with
 */
export function rateLimitAttribution(
  drainNow: number | null,
  drainAt429: number | null
): 'ours' | 'theirs' | 'unknown' {
  if (drainNow === null || drainAt429 === null) return 'unknown';

  return drainNow >= drainAt429 * RATE_LIMIT_OTHER_USER_SHARE ? 'theirs' : 'ours';
}

/**
 * Checks whether the last rate limit was ours or the other user's.
 *
 * The plan is shared, and the limit it enforces is the limit of the whole
 * thing. So when the provider says no, the queue slows down and then looks
 * at the plan:
 *
 *   - the plan drained more slowly after the slowdown → it was us, and the
 *     slower pace is the right one
 *   - the plan drained at the same speed → somebody else is filling it,
 *     and slowing down achieves nothing but a smaller backlog, so the pace
 *     goes back to what it was
 */
function reviewRateLimitSuspect(): void {
  if (!rateLimitSuspect) return;

  const suspect = rateLimitSuspect;

  // Give the plan a few minutes to show what it does.
  if (Date.now() - suspect.at < RATE_LIMIT_REVIEW_MS) return;

  rateLimitSuspect = null;

  const drainNow = currentDrainPointsPerHour();
  const attribution = rateLimitAttribution(drainNow, suspect.drainAt429);

  if (attribution === 'unknown') {
    // Nothing to compare with: keep the slower pace and let the slow
    // recovery bring it back if the provider stops saying no.
    return;
  }

  // The plan is not being spent any slower than before. Somebody else is
  // filling it, and our pace is not what filled it.
  if (attribution === 'theirs' && drainNow !== null) {
    const restored = Math.min(maxParallelAnalyses(), suspect.workersAt429);
    rateLimitWorkers = restored;
    lastRateLimitRecovery = Date.now();
    rateLimitIsOurs = false;

    log(
      `the plan is still being spent at the same speed (${drainNow.toFixed(2)} points/h) ` +
      `after slowing down: the rate limit is not ours — back to ${restored} video(s) at a time`
    );
    return;
  }

  // The plan drained more slowly once we slowed down: that was us.
  rateLimitIsOurs = true;
  log(
    `the plan drained more slowly after the slowdown: the rate limit is ours — ` +
    `staying at ${rateLimitWorkers} video(s) at a time`
  );
}

/**
 * How many videos may be worked on at the same time.
 *
 * The plan says how much room is left and how long the window has left to
 * live. Together they say how fast the plan may be spent before it runs
 * out before it renews — and what it does not spend is lost when the
 * window renews. So:
 *
 *   - room to spare → work harder: more videos at a time, and the room
 *     that nobody used is gone
 *   - no room → work slower: a plan that runs out before its window
 *     renews leaves the queue idle until the window rolls over, which can
 *     be days
 *
 * The pace follows the window that renews soonest: its allowance is the
 * one that is lost when it renews. The other window is a brake, and only
 * for when it is clearly over-spent.
 */
function analysisConcurrency(): number {
  let ratio: number | null = null;
  let brake: number | null = null;

  for (const state of smartStates.values()) {
    if (state.roomRatio !== null) {
      if (ratio === null || state.roomRatio < ratio) ratio = state.roomRatio;
    }
    if (state.brakeRatio !== null) {
      if (brake === null || state.brakeRatio < brake) brake = state.brakeRatio;
    }
  }

  if (ratio === null) {
    // The plan could not be read: one video at a time, as always.
    return parallelAnalyses;
  }

  // The room says how many times faster the plan could be spent, so the
  // workers walk towards that: with two workers and a room of two and a
  // half, five would fit. They go one step at a time, because the room is
  // measured against the current consumption: going straight to the target
  // would overshoot, as the room shrinks while the queue speeds up.
  //
  // They only move when the room has moved a clear step. The ratio drifts
  // around the boundary of a whole number, because the plan publishes
  // whole percentages, and flipping back and forth every few minutes would
  // be noise.
  const target = Math.round(parallelAnalyses * ratio);
  const step =
    target > parallelAnalyses + 0.4 ? 1 : target < parallelAnalyses - 0.4 ? -1 : 0;
  let wanted = Math.max(
    1,
    Math.min(maxParallelAnalyses(), parallelAnalyses + step)
  );

  // The provider has the last word: a 429 halves the pace, and the pace
  // creeps back up if the provider keeps saying yes.
  // Was the last rate limit ours, or the other user's?
  reviewRateLimitSuspect();

  if (Date.now() - lastRateLimitRecovery > RATE_LIMIT_RECOVERY_MS) {
    rateLimitWorkers = Math.min(maxParallelAnalyses(), rateLimitWorkers + 1);
    lastRateLimitRecovery = Date.now();
  }

  wanted = Math.min(wanted, rateLimitWorkers);

  // The brake: the plan would be spent faster than its window allows.
  if (brake !== null && brake < BRAKE_RATIO) {
    wanted = 1;
  }

  if (wanted === parallelCandidate) {
    parallelAgreement += 1;
  } else {
    parallelCandidate = wanted;
    parallelAgreement = 1;
  }

  if (
    parallelAgreement >= PARALLEL_HYSTERESIS &&
    parallelCandidate !== parallelAnalyses
  ) {
    log(
      `the plan leaves room for ${parallelCandidate} video(s) at a time ` +
      `(was ${parallelAnalyses})`
    );
    parallelAnalyses = parallelCandidate;
  }

  // It is published, so the dashboard says how hard the queue is working.
  setAiConcurrency(parallelAnalyses);

  return parallelAnalyses;
}

/**
 * The analyses being worked on right now.
 *
 * A pool, not a batch: a worker that finishes takes the next video at
 * once. The plan allows far more than the queue could do with the batches,
 * and the machine was waiting on the slowest of every three.
 */
const pool = new Set<Promise<void>>();

/** True while the pool is being filled, so two fills do not overlap. */
let filling = false;

/** True when a fill was asked for while another one was running. */
let fillAgain = false;

/**
 * Fills the pool: claims videos and starts analysing them until there is
 * no room for more.
 *
 * It is called from the tick and from every worker that finishes, so a
 * free slot is taken again at once.
 */
async function fillPool(): Promise<void> {
  if (filling) {
    fillAgain = true;
    return;
  }

  filling = true;
  try {
    do {
      fillAgain = false;

      while (pool.size < parallelAnalyses) {
        // A pause can be raised while we work (upstream fault, operator).
        if (isPaused()) break;

        // The in-memory queue first: the videos that were just indexed.
        // Then the database, for any pending video we missed (e.g. from a
        // prior run).
        let asset: IndexedVideoAsset;
        let claimed: {
          imageId: number;
          absolutePath: string;
          folderId: number;
          mtimeMs: number;
          contextId: number | null;
        } | null = null;

        if (queue.length > 0) {
          asset = queue.shift()!;
        } else {
          claimed = await claimNextPending();
          if (!claimed) break;
          asset = {
            imageId: claimed.imageId,
            assetKey: '',
            relativePath: '',
            absolutePath: claimed.absolutePath,
            folderId: claimed.folderId,
            mediaType: 'video' as const,
            extension: '',
            fileSize: 0,
            mtimeMs: claimed.mtimeMs,
            durationMs: null,
            width: null,
            height: null,
            // A post of a re-analysis carries the context of its pass.
            contextId: claimed.contextId ?? null,
          };
        }

        const target = asset;
        const task = processOne(target)
          .catch(async (e) => {
            // The analyzer throws structured errors for the two upstream
            // conditions that must pause the queue instead of failing a
            // video.
            if (e instanceof RateLimitedError) {
              noteRateLimited(e.retryAfterSec);
              // Reset the asset to pending so a later tick picks it up.
              await resetToPending(target.imageId);
              // Push the asset back to the head of the queue for resume
              // order.
              queue.unshift(target);
              return;
            }
            if (e instanceof UpstreamUnavailableError) {
              await noteUpstreamUnavailable(e, target.imageId);
              queue.unshift(target);
              return;
            }
            throw e;
          })
          .finally(() => {
            pool.delete(task);
            // The slot is free: take the next video at once.
            void fillPool();
          });

        pool.add(task);
      }
    } while (fillAgain);
  } finally {
    filling = false;
  }
}

async function tick(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    // The library is reconciled with the queue before anything else: a video
    // that was indexed while nothing was listening has to be in the queue
    // before the worker can pick it up.
    await maybeReconcile();

    // The depth is published before anything else, so it is fresh even
    // while the queue is paused - which is when it matters most.
    await refreshQueueDepth();

    // The plan is read first: it decides whether the pool's wall or the
    // operator's own budget is the limit, and that answer has to be in
    // place before the budget is looked at.
    await applySharedPlan();

    // The usage limit is checked before anything is claimed: a poll that
    // would blow through the budget must not start.
    await applyUsageLimit();

    // A cooldown after a transient upstream fault elapsed → try again.
    if (quotaPausedUntil !== null && Date.now() >= quotaPausedUntil) {
      quotaPausedUntil = null;
      quotaAttempts = 0;
      log("the upstream cooldown elapsed — retrying");
    }

    // Rate-limit window elapsed → clear the window and continue.
    if (rateLimitedUntil !== null && Date.now() >= rateLimitedUntil) {
      rateLimitedUntil = null;
      lastRetryAfterSec = null;
      if (!manualPaused && !upstreamPaused) pausedAt = null;
      log('rate-limit window elapsed, resuming the queue');
    }
    // Any pause (operator, upstream fault, rate limit) stops new claims.
    if (isPaused()) return;

    // How many videos may be worked on at the same time: the room the
    // plan leaves. Nothing is wasted — what the plan does not spend in a
    // window is lost when the window renews — but going faster than the
    // plan lasts would exhaust it early and leave the queue idle until
    // the window renews.
    analysisConcurrency();

    // The pool is filled and left running: a worker that finishes takes
    // the next video at once, without waiting for the others. Waiting for
    // the whole batch made the slowest of them hold the rest hostage, and
    // the queue ran at a third of what the plan allows.
    await fillPool();

    if (pool.size === 0) {
      // The queue is empty — a good moment to re-check the posts whose
      // domain may have moved on (a newer domain was proposed since they
      // were analysed).
      await maybeRunRecanonicalization();
    }
  } catch (e) {
    log(`tick failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    draining = false;
  }
}

async function processOne(asset: IndexedVideoAsset): Promise<void> {
  log(`processing: id=${asset.imageId}`);
  // Tracked so the reclaim sweep never resets the video we are working on.
  inFlightImageIds.add(asset.imageId);
  try {
    await markRunning(asset.imageId);
    const result = await analyzeVideo(asset);
    if (result.status === 'failed') {
      // A failure is not a dead letter: the attempt is counted and the next
      // one is scheduled, so the video is tried again when its backoff has
      // elapsed — unless it has run out of attempts, in which case it is
      // parked and waits for a human.
      const config = await readAiConfig();
      const attempts = await recordAttempt(asset.imageId);
      const retryAt = config.queue.retryFailures
        ? nextAttemptAt(attempts, config.queue)
        : null;
      await markFailed(asset.imageId, result.reason ?? 'unknown', {
        attempts,
        nextAttemptAt: retryAt,
      });
      log(
        `failed: id=${asset.imageId} reason=${result.reason} attempt=${attempts}` +
          (retryAt ? ` — retried at ${retryAt}` : ' — parked')
      );
      // Brief backoff so we don't tight-loop on persistent failures.
      await sleep(RETRY_DELAY_MS);
    } else if (result.status === 'skipped') {
      log(`skipped: id=${asset.imageId} reason=${result.reason}`);
    } else {
      log(`done: id=${asset.imageId} in ${result.durationMs}ms; domains=${result.domains?.join(', ')}`);
      // The upstream answered, so the cooldown ladder starts over.
      quotaAttempts = 0;
    }
    // Surface a periodic status line.
    try {
      const summary = await getStatusSummary();
      log(
        `queue: total=${summary.totalVideos} ok=${summary.byStatus.ok ?? 0} pending=${summary.byStatus.pending ?? 0} failed=${summary.byStatus.failed ?? 0}`,
      );
    } catch {
      /* ignore — status is best-effort */
    }
  } finally {
    inFlightImageIds.delete(asset.imageId);
  }
}
