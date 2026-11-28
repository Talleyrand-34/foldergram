import { describe, expect, it } from 'vitest';

import {
  defaultAiConfig,
  defaultQueuePolicy,
  mergeAiConfig,
  normalizeAiConfig,
  normalizeQueuePolicy,
  type AiQueuePolicy
} from '../../plugins/ai-analysis/src/config.js';
import {
  nextAttemptAt,
  planReconcile,
  queueIsAutomatic
} from '../../plugins/ai-analysis/src/reconciler.js';

/**
 * The queue's policy is the difference between a queue that follows the
 * library and a queue that waits for somebody to push it.
 *
 * The failure this guards against: the library grew, nothing was queued, and
 * every signal said everything was fine — for nine days.
 */

describe('the queue policy', () => {
  it('follows the library by default', () => {
    const policy = defaultQueuePolicy();

    // Not manual: a queue that has to be pushed is a queue that stops
    // without anybody noticing.
    expect(policy.mode).toBe('auto');
    expect(policy.retryFailures).toBe(true);
    expect(policy.maxAttempts).toBe(3);
    // The batch is the throttle: a backlog is worked off at a steady rate.
    expect(policy.reconcileBatchSize).toBeGreaterThan(0);
    expect(policy.reconcileBatchSize).toBeLessThanOrEqual(1000);
    expect(policy.retryBackoffMinutes.length).toBeGreaterThan(0);
  });

  it('is part of the configuration', () => {
    const config = defaultAiConfig();
    expect(config.queue.mode).toBe('auto');
    expect(normalizeAiConfig(null).queue.mode).toBe('auto');
  });

  it('falls back to the defaults for a corrupt value', () => {
    expect(normalizeQueuePolicy(null)).toEqual(defaultQueuePolicy());
    expect(normalizeQueuePolicy('nonsense')).toEqual(defaultQueuePolicy());
    expect(normalizeQueuePolicy({})).toEqual(defaultQueuePolicy());
  });

  it('clamps the numbers into their supported range', () => {
    const policy = normalizeQueuePolicy({
      reconcileIntervalMinutes: 0,
      reconcileBatchSize: 10_000_000,
      maxAttempts: 0,
      retryBackoffMinutes: [0, -5, 999999]
    });

    expect(policy.reconcileIntervalMinutes).toBeGreaterThanOrEqual(1);
    expect(policy.reconcileBatchSize).toBeLessThanOrEqual(100_000);
    expect(policy.maxAttempts).toBeGreaterThanOrEqual(1);
    expect(policy.retryBackoffMinutes.every((entry) => entry > 0)).toBe(true);
  });

  it('keeps the fields a patch does not mention', () => {
    const current = defaultAiConfig();
    const merged = mergeAiConfig(current, { queue: { mode: 'manual' } });

    expect(merged.queue.mode).toBe('manual');
    // The rest of the policy is untouched.
    expect(merged.queue.reconcileIntervalMinutes).toBe(current.queue.reconcileIntervalMinutes);
    expect(merged.queue.retryBackoffMinutes).toEqual(current.queue.retryBackoffMinutes);
  });

  it('knows which modes queue by themselves', () => {
    expect(queueIsAutomatic('manual')).toBe(false);
    expect(queueIsAutomatic('auto')).toBe(true);
    expect(queueIsAutomatic('backfill')).toBe(true);
  });
});

describe('the sweep decides what to queue', () => {
  const policy: AiQueuePolicy = {
    ...defaultQueuePolicy(),
    reconcileBatchSize: 10
  };

  it('queues nothing in the manual mode, and says so', () => {
    const plan = planReconcile(
      { ...policy, mode: 'manual' },
      { unanalysed: 500, retryableFailed: 20 }
    );

    expect(plan.manual).toBe(true);
    expect(plan.queueUnanalysed).toBe(0);
    expect(plan.queueRetries).toBe(0);
    // The backlog is still reported: it is what the status endpoint shows.
    expect(plan.unanalysed).toBe(500);
    expect(plan.retryableFailed).toBe(20);
  });

  it('queues the backlog in bounded batches', () => {
    const plan = planReconcile(policy, { unanalysed: 500, retryableFailed: 0 });

    expect(plan.queueUnanalysed).toBe(10);
    expect(plan.queueUnanalysed).toBeLessThanOrEqual(policy.reconcileBatchSize);
  });

  it('retries the failures before the fresh videos', () => {
    const plan = planReconcile(policy, { unanalysed: 500, retryableFailed: 4 });

    // A video that failed once is closer to being analysed than one nobody
    // has looked at.
    expect(plan.queueRetries).toBe(4);
    expect(plan.queueUnanalysed).toBe(6);
  });

  it('never queues more than there is', () => {
    const plan = planReconcile(policy, { unanalysed: 3, retryableFailed: 1 });

    expect(plan.queueUnanalysed).toBe(3);
    expect(plan.queueRetries).toBe(1);
  });
});

describe('a failure is scheduled for another attempt', () => {
  const policy: AiQueuePolicy = {
    ...defaultQueuePolicy(),
    maxAttempts: 3,
    retryBackoffMinutes: [5, 30]
  };
  const now = new Date('2026-11-28T12:00:00.000Z');

  it('waits longer after every failure', () => {
    const first = nextAttemptAt(1, policy, now);
    const second = nextAttemptAt(2, policy, now);

    expect(first).toBe('2026-11-28T12:05:00.000Z');
    expect(second).toBe('2026-11-28T12:30:00.000Z');
  });

  it('parks a video that ran out of attempts', () => {
    // No next attempt: the video waits for a human instead of being tried
    // forever.
    expect(nextAttemptAt(3, policy, now)).toBeNull();
    expect(nextAttemptAt(4, policy, now)).toBeNull();
  });

  it('uses the last rung of the ladder for every attempt beyond it', () => {
    const longer: AiQueuePolicy = {
      ...defaultQueuePolicy(),
      maxAttempts: 5,
      retryBackoffMinutes: [5, 30]
    };

    expect(nextAttemptAt(4, longer, now)).toBe('2026-11-28T12:30:00.000Z');
  });
});
