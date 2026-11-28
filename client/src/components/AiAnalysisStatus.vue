<!--
  AiAnalysisStatus — live status of the AI analysis plugin.

  Polls GET /api/plugins/ai-analysis/status every 10s (configurable). Shows:
    - total videos in the library
    - breakdown by status (ok / pending / running / failed / skipped / unanalyzed)
    - when the oldest pending item was queued
    - a "Refresh now" button for immediate updates

  No manual refresh button is wired to the server; the user triggers
  analysis per-folder/per-post from the buttons added in commit cda2145.
  This component is purely observational.
-->

<template>
  <section class="card p-5 md:p-6 flex flex-col gap-4">
    <header class="flex items-start justify-between gap-4 max-sm:flex-col max-sm:items-stretch">
      <div>
        <span class="eyebrow">{{ t('ai.status.eyebrow') }}</span>
        <h2 class="m-0 text-[1.1rem]">{{ t('ai.status.title') }}</h2>
        <p class="m-0 mt-[0.15rem] text-muted text-[0.86rem]">{{ t('ai.status.subtitle') }}</p>
      </div>
      <button
        type="button"
        class="inline-flex items-center justify-center self-start px-3 py-[0.5rem] text-[0.78rem] font-semibold leading-none rounded-[0.55rem] border border-border bg-surface-hover text-text hover:bg-border transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="loading"
        @click="refresh"
      >
        <span :class="loading ? 'i-fluent-arrow-sync-16-filled animate-spin' : 'i-fluent-arrow-sync-16-regular'" class="w-[0.95rem] h-[0.95rem] mr-[0.4rem]" aria-hidden="true" />
        {{ t('ai.status.refresh') }}
      </button>
    </header>

    <div v-if="error" class="px-3 py-2 rounded-[0.55rem] border border-[rgba(217,48,37,0.24)] text-[0.86rem] text-[#b42318] bg-[rgba(217,48,37,0.08)]">
      {{ error }}
    </div>

    <div
      v-if="rateLimit && rateLimit.limitedUntil && rateLimit.limitedUntil > Date.now()"
      class="px-3 py-2 rounded-[0.55rem] border border-[rgba(214,48,49,0.32)] text-[0.84rem] bg-[rgba(214,48,49,0.06)]"
    >
      <p class="m-0 flex items-center gap-[0.5rem] text-[#b42318]">
        <span class="i-fluent-pause-16-filled w-[1rem] h-[1rem]" aria-hidden="true" />
        <span class="font-semibold">{{ t('ai.rateLimit.paused') }}</span>
        <span class="text-muted">·</span>
        <span class="font-mono">
          {{ t('ai.rateLimit.resumesAt', { iso: rateLimit.limitedUntilIso }) }}
        </span>
      </p>
      <p class="m-0 mt-[0.25rem] text-[0.78rem] text-muted">
        {{ t('ai.rateLimit.retryAfter', { seconds: rateLimit.retryAfterSec }) }}
      </p>
    </div>

    <!--
      The backlog: what the queue is NOT doing.

      An idle queue with a backlog behind it is a queue that stopped without
      anybody noticing, so it is said in plain words. This is the panel that
      would have shown the nine silent days.
    -->
    <div
      v-if="backlogSize > 0"
      class="px-3 py-2 rounded-[0.55rem] border border-[rgba(214,48,49,0.32)] text-[0.84rem] bg-[rgba(214,48,49,0.06)]"
    >
      <p class="m-0 flex items-center gap-[0.5rem] text-[#b42318]">
        <span class="i-fluent-alert-16-filled w-[1rem] h-[1rem]" aria-hidden="true" />
        <span class="font-semibold">{{ t('ai.backlog.title') }}</span>
      </p>
      <p class="m-0 mt-[0.25rem] text-[0.8rem]">
        {{ t('ai.backlog.unanalyzed', { n: unanalysedCount }) }}
        <span v-if="retryableFailedCount > 0" class="text-muted">
          · {{ t('ai.backlog.retries', { n: retryableFailedCount }) }}
        </span>
        <span v-if="parkedFailedCount > 0" class="text-muted">
          · {{ t('ai.backlog.parked', { n: parkedFailedCount }) }}
        </span>
      </p>
      <p class="m-0 mt-[0.25rem] text-[0.78rem] text-muted">
        {{ t('ai.backlog.mode', { mode: queueMode }) }}
        <span v-if="oldestUnanalysedRelative">· {{ oldestUnanalysedRelative }}</span>
      </p>
    </div>

    <!-- Whether the queue is working, and the button that stops it. -->
    <div
      class="flex items-center gap-[0.5rem] flex-wrap px-3 py-2 rounded-[0.55rem] border border-border bg-surface-alt"
    >
      <span class="i-fluent-text-recognition-24-regular w-[1rem] h-[1rem]" aria-hidden="true" />
      <span class="text-[0.8rem] font-semibold">
        {{ queuePaused ? t('ai.status.queuePaused') : t('ai.status.queueRunning') }}
      </span>
      <span v-if="queuePaused && queueCause" class="text-[0.78rem] text-muted">
        · {{ queueCause }}
      </span>
      <button
        type="button"
        class="inline-flex items-center gap-[0.35rem] px-3 py-[0.5rem] text-[0.78rem] font-semibold leading-none rounded-[0.55rem] border border-border bg-surface-hover text-text hover:bg-border transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="queueBusy"
        @click="toggleQueue"
      >
        <span
          :class="queuePaused ? 'i-fluent-play-16-filled' : 'i-fluent-pause-16-filled'"
          class="w-[0.95rem] h-[0.95rem]"
          aria-hidden="true"
        />
        {{ queuePaused ? t('ai.status.queueStart') : t('ai.status.queueStop') }}
      </button>
      <span v-if="queueResult" class="text-[0.78rem] text-muted italic">
        {{ queueResult }}
      </span>
      <span v-if="queuePaused && !queueNeedsOperator" class="text-[0.76rem] text-muted italic">
        {{ t('ai.status.queueLiftsItself') }}
      </span>
    </div>

    <div class="flex items-center gap-[0.5rem] flex-wrap">
      <button
        type="button"
        class="inline-flex items-center gap-[0.35rem] px-3 py-[0.5rem] text-[0.78rem] font-semibold leading-none rounded-[0.55rem] border border-border bg-surface-hover text-text hover:bg-border transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="backfillBusy"
        @click="runBackfill"
      >
        <span class="i-fluent-arrow-download-16-regular w-[0.95rem] h-[0.95rem]" aria-hidden="true" />
        {{ backfillBusy ? t('ai.backfill.running') : t('ai.backfill.runBackfill') }}
      </button>
      <span v-if="backfillResult" class="text-[0.78rem] text-muted italic">
        {{ backfillResult }}
      </span>
    </div>

    <div v-if="status" class="grid grid-cols-2 sm:grid-cols-4 gap-[0.75rem]">
      <div class="rounded-[0.7rem] border border-border bg-surface-alt px-3 py-[0.7rem]">
        <span class="block text-[0.7rem] font-bold tracking-[0.08em] text-muted uppercase">{{ t('ai.status.total') }}</span>
        <span class="block mt-[0.15rem] text-[1.4rem] font-medium tabular-nums">{{ status.totalVideos }}</span>
        <span class="block text-[0.74rem] text-muted">{{ t('ai.status.videos') }}</span>
      </div>
      <div class="rounded-[0.7rem] border border-border bg-surface-alt px-3 py-[0.7rem]">
        <span class="block text-[0.7rem] font-bold tracking-[0.08em] text-muted uppercase">{{ t('ai.status.ok') }}</span>
        <span class="block mt-[0.15rem] text-[1.4rem] font-medium tabular-nums">{{ count('ok') }}</span>
        <span class="block text-[0.74rem] text-muted">{{ t('ai.status.analyzed') }}</span>
      </div>
      <div class="rounded-[0.7rem] border border-border bg-surface-alt px-3 py-[0.7rem]">
        <span class="block text-[0.7rem] font-bold tracking-[0.08em] text-muted uppercase">{{ t('ai.status.pending') }}</span>
        <span class="block mt-[0.15rem] text-[1.4rem] font-medium tabular-nums">{{ pendingTotal }}</span>
        <span class="block text-[0.74rem] text-muted">
          <template v-if="oldestPendingRelative">{{ oldestPendingRelative }}</template>
          <template v-else>{{ t('ai.status.noQueue') }}</template>
        </span>
      </div>
      <div class="rounded-[0.7rem] border border-border bg-surface-alt px-3 py-[0.7rem]">
        <span class="block text-[0.7rem] font-bold tracking-[0.08em] text-muted uppercase">{{ t('ai.status.failed') }}</span>
        <span class="block mt-[0.15rem] text-[1.4rem] font-medium tabular-nums">{{ count('failed') }}</span>
        <span class="block text-[0.74rem] text-muted">{{ t('ai.status.failures') }}</span>
      </div>
    </div>

    <p v-if="status && status.totalVideos > 0" class="m-0 text-[0.78rem] text-muted">
      {{ t('ai.status.hint') }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  fetchAiStatus,
  fetchRateLimit,
  pauseAiAnalysis,
  resumeAiAnalysis,
  triggerAutoBackfill,
  type AiStatusSummary,
  type RateLimitState,
} from '../api/ai-analysis';

const { t, locale } = useI18n();
const POLL_INTERVAL_MS = 10_000;

const status = ref<AiStatusSummary | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const lastUpdated = ref<number | null>(null);
const rateLimit = ref<RateLimitState | null>(null);
const backfillBusy = ref(false);
const backfillResult = ref<string | null>(null);
const queueBusy = ref(false);
const queueResult = ref<string | null>(null);

/** True when the worker is not claiming anything new. */
const queuePaused = computed(() => status.value?.worker?.paused === true);

/** Why the queue is stopped, when it is. */
const queueCause = computed(() => status.value?.worker?.cause ?? null);

/**
 * Whether the operator is the one who has to lift the pause.
 *
 * The queue lifts itself when the pause is the provider's fault - a rate
 * limit, an upstream fault, the plan running out of room. A pause an
 * operator asked for only they can lift.
 */
const queueNeedsOperator = computed(() => status.value?.worker?.requiresAction === true);

let pollTimer: ReturnType<typeof setInterval> | null = null;

async function refresh() {
  loading.value = true;
  error.value = null;
  try {
    const [s, rl] = await Promise.all([
      fetchAiStatus(),
      fetchRateLimit(),
    ]);
    status.value = s;
    rateLimit.value = rl;
    lastUpdated.value = Date.now();
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('ai.status.error');
  } finally {
    loading.value = false;
  }
}

/**
 * Stops the queue, or starts it again.
 *
 * The queue is the operator's to stop: the videos already being worked on
 * finish, and the rest wait.
 */
async function toggleQueue() {
  queueBusy.value = true;
  queueResult.value = null;
  try {
    const r = queuePaused.value ? await resumeAiAnalysis() : await pauseAiAnalysis();
    status.value = r;
    queueResult.value = queuePaused.value ? t('ai.status.queueStopped') : t('ai.status.queueStarted');
  } catch (e) {
    queueResult.value = e instanceof Error ? e.message : t('ai.status.queueFailed');
  } finally {
    queueBusy.value = false;
  }
}

async function runBackfill() {
  backfillBusy.value = true;
  backfillResult.value = null;
  try {
    const r = await triggerAutoBackfill();
    if (!r) {
      backfillResult.value = t('ai.backfill.failed');
    } else if (r.videosQueued === 0) {
      backfillResult.value = t('ai.backfill.nothingToQueue');
    } else {
      backfillResult.value = t('ai.backfill.queued', {
        folders: r.foldersScanned,
        videos: r.videosQueued,
      });
    }
  } catch {
    backfillResult.value = t('ai.backfill.failed');
  } finally {
    backfillBusy.value = false;
  }
}

function count(key: string): number {
  return status.value?.byStatus[key] ?? 0;
}

/** The policy the queue is running under. */
const queueMode = computed(() => status.value?.queue?.mode ?? 'auto');

/** The videos nobody has analysed yet. */
const unanalysedCount = computed(() => status.value?.queue?.unanalysed ?? count('unanalyzed'));

/** The failed videos that will be tried again on their own. */
const retryableFailedCount = computed(() => status.value?.queue?.retryableFailed ?? 0);

/** The failed videos that ran out of attempts and wait for a human. */
const parkedFailedCount = computed(() => status.value?.queue?.parkedFailed ?? 0);

/** How much of the library is waiting for an analysis. */
const backlogSize = computed(() => unanalysedCount.value + retryableFailedCount.value);

/** When the oldest video nobody has analysed was indexed. */
const oldestUnanalysedRelative = computed(() => {
  const iso = status.value?.queue?.oldestUnanalysedAt;
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return null;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return t('ai.backlog.agedJustNow');
  if (diffSec < 3600) return t('ai.backlog.agedMinutes', { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t('ai.backlog.agedHours', { n: Math.floor(diffSec / 3600) });
  return t('ai.backlog.agedDays', { n: Math.floor(diffSec / 86400) });
});

const pendingTotal = computed(() => {
  if (!status.value) return 0;
  return (status.value.byStatus.pending ?? 0) + (status.value.byStatus.running ?? 0);
});

const oldestPendingRelative = computed(() => {
  if (!status.value?.oldestPendingAt) return null;
  const ts = Date.parse(status.value.oldestPendingAt);
  if (Number.isNaN(ts)) return null;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return t('ai.status.queuedJustNow');
  if (diffSec < 3600) return t('ai.status.queuedMinutesAgo', { n: Math.floor(diffSec / 60) });
  return t('ai.status.queuedHoursAgo', { n: Math.floor(diffSec / 3600) });
});

onMounted(() => {
  void refresh();
  pollTimer = setInterval(refresh, POLL_INTERVAL_MS);
});

onBeforeUnmount(() => {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
});
</script>
