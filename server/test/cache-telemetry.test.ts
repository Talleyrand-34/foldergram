import { metrics } from '@opentelemetry/api';
import {
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader
} from '@opentelemetry/sdk-metrics';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  recordCacheBackend,
  recordCacheEvent,
  resetCacheTelemetry
} from '../src/observability/cache-telemetry.js';

interface MetricPoint {
  readonly attributes: Record<string, unknown>;
  readonly value: number;
}

function collect(exporter: InMemoryMetricExporter): Map<string, MetricPoint[]> {
  const collected = new Map<string, MetricPoint[]>();

  for (const resourceMetrics of exporter.getMetrics()) {
    for (const scopeMetrics of resourceMetrics.scopeMetrics) {
      for (const metric of scopeMetrics.metrics) {
        const points = metric.dataPoints.map((point) => ({
          attributes: (point as { attributes?: Record<string, unknown> }).attributes ?? {},
          value: (point as { value?: unknown }).value as number
        }));

        collected.set(metric.descriptor.name, points);
      }
    }
  }

  return collected;
}

describe('cache telemetry', () => {
  let exporter: InMemoryMetricExporter;
  let provider: MeterProvider;

  beforeEach(() => {
    // The global provider can only be set once per process, so it is reset
    // between the tests.
    metrics.disable();
    resetCacheTelemetry();

    exporter = new InMemoryMetricExporter();
    provider = new MeterProvider({
      readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 600_000 })]
    });

    metrics.setGlobalMeterProvider(provider);
  });

  afterEach(async () => {
    await provider.shutdown();
    metrics.disable();
    resetCacheTelemetry();
  });

  it('counts the answers the cache had ready', async () => {
    recordCacheEvent('hit');
    recordCacheEvent('hit');
    recordCacheEvent('miss');
    recordCacheEvent('write');

    await provider.forceFlush();
    const collected = collect(exporter);

    expect(collected.get('foldergram.cache.hit')?.[0]?.value).toBe(2);
    expect(collected.get('foldergram.cache.miss')?.[0]?.value).toBe(1);
    expect(collected.get('foldergram.cache.write')?.[0]?.value).toBe(1);
  });

  it('counts the times the cache server could not be reached', async () => {
    recordCacheEvent('error');

    await provider.forceFlush();
    const collected = collect(exporter);

    expect(collected.get('foldergram.cache.error')?.[0]?.value).toBe(1);
  });

  it('publishes which backend is in use', async () => {
    recordCacheBackend('valkey');

    await provider.forceFlush();
    const collected = collect(exporter);

    const points = collected.get('foldergram.cache.backend');
    expect(points).toHaveLength(1);
    expect(points?.[0]?.value).toBe(1);
    expect(points?.[0]?.attributes).toMatchObject({ backend: 'valkey' });
  });

  it('takes the previous backend back when it changes', async () => {
    recordCacheBackend('valkey');
    recordCacheBackend('memory');

    await provider.forceFlush();
    const collected = collect(exporter);

    const points = collected.get('foldergram.cache.backend') ?? [];
    const valkey = points.find((point) => point.attributes.backend === 'valkey');
    const memory = points.find((point) => point.attributes.backend === 'memory');

    // The one that is in use is 1, the one that is not is 0: the sum is the
    // backend of this moment.
    expect(valkey?.value).toBe(0);
    expect(memory?.value).toBe(1);
  });

  it('keeps the key of the answer out of the labels', async () => {
    recordCacheEvent('hit');

    await provider.forceFlush();
    const collected = collect(exporter);

    const labels = Object.keys(collected.get('foldergram.cache.hit')?.[0]?.attributes ?? {});
    expect(labels).toEqual([]);
  });
});
