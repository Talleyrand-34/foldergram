/**
 * Telemetry of the cache.
 *
 * The cache is the answer to "how much of the work is being repeated": the
 * queue summary, the backlog and the canonicalizer's context are read over
 * and over, and the cache is what stops the database from answering them
 * again and again.
 *
 * So the numbers of the cache are published like the numbers of the
 * database: how often an answer was there, how often it had to be computed,
 * how often it was written, how often the cache server could not be reached,
 * and which backend is in use.
 *
 * The key of an entry is never a label: there would be one series per
 * answer, and the backend would grow without bound.
 */

import { metrics, type Attributes, type Counter, type UpDownCounter } from '@opentelemetry/api';

import { getInstruments } from './instruments.js';

/** The kinds of answer the cache keeps track of. */
export type CacheOutcome = 'hit' | 'miss' | 'write' | 'error';

interface CacheInstruments {
  readonly hits: Counter;
  readonly misses: Counter;
  readonly writes: Counter;
  readonly errors: Counter;
  readonly backend: UpDownCounter;
}

function getCacheInstruments(): CacheInstruments {
  return getInstruments('cache', (meter) => ({
    hits: meter.createCounter('foldergram.cache.hit', {
      description: 'Answers the cache had ready'
    }),
    misses: meter.createCounter('foldergram.cache.miss', {
      description: 'Answers the cache had to compute'
    }),
    writes: meter.createCounter('foldergram.cache.write', {
      description: 'Answers the cache kept'
    }),
    errors: meter.createCounter('foldergram.cache.error', {
      description: 'Times the cache server could not be reached'
    }),
    backend: meter.createUpDownCounter('foldergram.cache.backend', {
      description: 'Which backend the cache is using (1 = in use, 0 = not)'
    })
  }));
}

/**
 * Records one event of the cache.
 *
 * It never throws: a broken measurement must not break the answer the caller
 * is waiting for.
 */
export function recordCacheEvent(outcome: CacheOutcome): void {
  try {
    const { hits, misses, writes, errors } = getCacheInstruments();

    if (outcome === 'hit') hits.add(1);
    else if (outcome === 'miss') misses.add(1);
    else if (outcome === 'write') writes.add(1);
    else errors.add(1);
  } catch {
    // The measurement is best effort.
  }
}

/**
 * Publishes which backend the cache is using.
 *
 * The up-down counter needs a delta, so the value of the backend that was
 * in use before is taken back and the one that is in use now is added.
 */
let lastBackend: string | null = null;

export function recordCacheBackend(backend: string): void {
  try {
    const labels: Attributes = { backend };
    const instrument = getCacheInstruments().backend;

    if (lastBackend !== null && lastBackend !== backend) {
      instrument.add(-1, { backend: lastBackend });
    }

    if (lastBackend !== backend) {
      instrument.add(1, labels);
      lastBackend = backend;
    }
  } catch {
    // The measurement is best effort.
  }
}

/** Forgets the published values. Used by the tests. */
export function resetCacheTelemetry(): void {
  lastBackend = null;
}

/** The instruments, for the tests that need to know the names. */
export const CACHE_METRIC_NAMES = {
  hits: 'foldergram.cache.hit',
  misses: 'foldergram.cache.miss',
  writes: 'foldergram.cache.write',
  errors: 'foldergram.cache.error',
  backend: 'foldergram.cache.backend'
} as const;

/** The meter the instruments belong to. */
export const CACHE_METER_SCOPE = 'foldergram';

/** Exposed so a test can build a meter provider of its own. */
export { metrics as otelMetrics };
