# The AI queue must never be silently idle

## The symptom

On 28 November 2026 the AI analysis of the library had been stopped for nine
days. The worker was running, the plan had room, the upstream was fine — and
nothing was being analysed.

```
GET /api/plugins/ai-analysis/status
{"totalVideos":78211,"byStatus":{"failed":3244,"ok":63418,"unanalyzed":11549},
 "oldestPendingAt":null,"worker":{"paused":false,"cause":null}}
```

`worker.paused` is `false` and the queue is empty. 11 549 videos had never
been analysed and 3 244 had failed. Nobody had noticed, because every signal
the system published said "everything is fine".

## Why it happened

Four things had to line up, and all four were structural rather than
accidental.

1. **Nothing reconciled the library against the queue.**
   The worker's claim query asks for `ai_status = 'pending'`. The only
   writers of `pending` were the `video.indexed` hook (deliberately not
   subscribed), the per-video and per-folder endpoints (a human clicking),
   and a boot-time backfill behind an environment variable. There was no
   standing question of the form *which videos of this library have not been
   analysed yet* — so the moment the queue drained, the system was idle for
   good.

2. **The policy lived in the environment, not in the configuration.**
   `AI_ANALYSIS_AUTO_QUEUE` and `AI_ANALYSIS_AUTO_BACKFILL` were read from
   `process.env`. They were invisible in the settings page, they could not be
   changed without editing a systemd unit and restarting, and nobody had set
   them. The decision that decides whether the library is ever analysed was
   made in a place nobody looks.

3. **A failure was terminal.**
   `ai_status = 'failed'` was never retried, except for rows whose error text
   matched a list of upstream patterns written for an old bug. A video whose
   analysis failed for a transient reason — the log is full of
   `llm json parse failed` — was a dead letter forever. 3 244 of them.

4. **Idle and busy looked the same.**
   `GET /status` reported `paused: false` and a set of counters. It never
   said *these N videos are not going to be analysed by anything, ever*.
   The one button that would have rescued the situation —
   `POST /api/plugins/ai-analysis/auto-backfill`, called by the client's
   "Run backfill" button — did not exist on the server: the client has been
   calling a 404 and rendering it as "nothing to queue".

## The fix

### A. The queue policy is part of the configuration

`config.queue` replaces the environment variables. It is persisted with the
rest of the plugin's settings, shown in the settings page, and read by the
worker on every tick.

| field | meaning |
| --- | --- |
| `mode` | `manual` — nothing automatic; `auto` — new videos are queued and the reconciler keeps up; `backfill` — `auto`, plus the whole library at boot |
| `reconcileIntervalMinutes` | how often the reconciler sweeps the library |
| `reconcileBatchSize` | how many videos one sweep may queue |
| `retryFailures` | whether a failed video is tried again |
| `maxAttempts` | how many attempts a video gets before it is parked |
| `retryBackoffMinutes` | the wait between the attempts |

### B. A reconciler: the queue follows the library

A sweep that asks the only question that matters — *which videos of this
library have never been analysed* — and puts a bounded batch of them in the
queue. It runs on a timer, it is idempotent (the work it does is derived
from the state of the library, not from a cursor), and it restarts safely.

It is the safety net under the hook: whatever the hook missed — the plugin
was down, the process was restarted mid-scan, the file arrived from another
plugin — the next sweep finds it.

### C. A failure is not a dead letter

`images` grows `ai_attempts` and `ai_next_attempt_at`. A failure schedules
the next attempt with a backoff, up to `maxAttempts`; after that the video is
parked with its error, visible in the status and retried only when somebody
asks.

### D. Idle is a state the system reports

The status endpoint grows a `backlog`: how many videos have never been
analysed, how many failed ones are waiting for their retry, how many are
parked. The worker says it out loud when the queue is empty and the backlog
is not — the log line that would have caught this on 19 November.

## The shape of the change

| file | what |
| --- | --- |
| `server/db/migrations/{postgres,sqlite}/0031_ai_analysis_queue.sql` | `ai_attempts`, `ai_next_attempt_at` |
| `server/src/observability/telemetry.ts` | `foldergram.ai.backlog`, `foldergram.ai.reconciled` |
| `plugins/ai-analysis/src/config.ts` | the queue policy: type, defaults, normalisation, merge |
| `plugins/ai-analysis/src/configStore.ts` | the policy in the view, seeded from the environment |
| `plugins/ai-analysis/src/storage.ts` | the backlog query, the bounded queueing, the attempt bookkeeping |
| `plugins/ai-analysis/src/reconciler.ts` | the sweep, and the pure decisions behind it |
| `plugins/ai-analysis/src/worker.ts` | the policy, the timer, the retry, the idle warning |
| `plugins/ai-analysis/src/api.ts` | the backlog in the status, `/auto-backfill`, `/rate-limit` |
| `plugins/ai-analysis/src/index.ts` | the hook subscription follows the policy |
| `client/src/...` | the backlog in the status panel, the policy in the settings page |
