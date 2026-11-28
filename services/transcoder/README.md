# hypergram-transcoder

The agent that runs ffmpeg on behalf of a Hypergram server.

Hypergram knows *what* a derivative should look like. The agent knows *what
this machine can encode*. The server sends the recipe, the agent runs it —
with the GPU when the recipe asks for it and with the CPU when it cannot.

The agent is a single file with no dependencies. It runs on any Node 22.

## Why

A Hypergram server that runs in a container has no GPU and a handful of CPU
cores, and every video preview is a full transcode. On the test library
(63 s, 1080×1920 VP9 → 720×1280 H.264) the same job takes:

| where | encoder | one job | three jobs at once |
| --- | --- | --- | --- |
| container host (6 cores) | `libx264` | 49.6 s | 132.7 s |
| minisforum (16 threads) | `libx264` | 7.3 s | 18.4 s |
| minisforum (Radeon 680M) | `h264_vaapi` | 9.0 s | 27.0 s |

So moving the work to the GPU box is worth 5–7× on its own, and the GPU
encoder keeps the CPU free for everything else on that host.

## Install

```bash
install -d /opt/hypergram-transcoder
install -m 0755 agent.mjs /opt/hypergram-transcoder/agent.mjs
install -m 0644 hypergram-transcoder.service /etc/systemd/system/

systemctl daemon-reload
systemctl enable --now hypergram-transcoder
```

The service needs a shared secret. Put a random one in the unit file:

```bash
openssl rand -hex 24
```

```
Environment=HYPERGRAM_TRANSCODER_TOKEN=<the secret>
```

The same secret goes into the Hypergram server as
`FFMPEG_TRANSCODER_TOKEN`. The agent refuses to start without one.

## Configuration

| variable | default | meaning |
| --- | --- | --- |
| `HYPERGRAM_TRANSCODER_HOST` | `0.0.0.0` | the address the agent listens on |
| `HYPERGRAM_TRANSCODER_PORT` | `8787` | the port the agent listens on |
| `HYPERGRAM_TRANSCODER_TOKEN` | — | the shared secret; required |
| `HYPERGRAM_TRANSCODER_ALLOW_ANONYMOUS` | `0` | `1` runs without a token (tests only) |
| `HYPERGRAM_TRANSCODER_CONCURRENCY` | `2` | how many encodes run at the same time |
| `HYPERGRAM_TRANSCODER_QUEUE` | `32` | how many jobs may wait for a slot |
| `HYPERGRAM_TRANSCODER_PRIORITY_LABELS` | the gallery's own labels | the labels that take the free slots first |
| `HYPERGRAM_TRANSCODER_TMP` | `/var/tmp/hypergram-transcoder` | where the source and the result are staged |
| `HYPERGRAM_TRANSCODER_FFMPEG` | `ffmpeg` | the ffmpeg binary to run |
| `HYPERGRAM_TRANSCODER_TIMEOUT_MS` | `1800000` | how long a single job may take |
| `HYPERGRAM_TRANSCODER_MAX_INPUT_BYTES` | `4294967296` | the largest source the agent accepts |
| `HYPERGRAM_TRANSCODER_DEVICE` | auto | the render node to use |

Keep the concurrency low on a host that does other work. The agent stages
the source file and the result on disk, so the temporary directory needs
room for one source plus one result per running job.

## The queue

The agent has a fixed number of slots, and the queue in front of them is
shared with everything that asks the agent to work: the gallery's own
thumbnails and previews, and the background jobs the plugins send (the AI
analysis plugin sends its audio extractions as `ai-audio`).

The queue is **not** first in, first out. A job with a high priority takes
the free slot first, so the media a visitor is waiting for is never stuck
behind a background job. The order inside a priority is the arrival order.

The priority comes from the `x-hypergram-priority` header, and a job without
the header is ordered by its label: the labels in
`HYPERGRAM_TRANSCODER_PRIORITY_LABELS` go first. The answer of
`GET /health` says how many jobs are waiting at each priority, and the log
line of a finished job says how long it waited for a slot:

```
[transcoder] video-preview: done in 9210 ms with vaapi (1234567 bytes, waited 412 ms, priority high)
```

## The GPU

The agent looks for the first `/dev/dri/renderD*` node and asks ffmpeg
whether it has `h264_vaapi` and `scale_vaapi`. When both are there, a plan
that asks for `vaapi` runs on the GPU. When they are not, the agent skips
that plan and runs the software one.

```bash
curl -s http://minisforum:8787/health
```

```json
{
  "ok": true,
  "encoder": "vaapi",
  "device": "/dev/dri/renderD128",
  "ffmpeg": "7.1.5-0+deb13u1",
  "concurrency": 2,
  "running": 0,
  "queued": 0,
  "queuedByPriority": { "high": 0, "normal": 0 }
}
```

## The protocol

### `POST /v1/transcode`

| header | meaning |
| --- | --- |
| `authorization: Bearer <token>` | the shared secret |
| `x-hypergram-plans` | base64 of `{ "plans": [{ "encoder": "vaapi", "args": [...] }] }` |
| `x-hypergram-label` | a name for the logs |
| `x-hypergram-priority` | `high` or `normal`; a high priority job takes the free slot first |
| `x-hypergram-input-name` | the file name of the source |
| `x-hypergram-output-name` | the file name of the result; its extension picks the container |

The body is the source file. The answer is the produced file, with
`x-hypergram-encoder` naming the plan that produced it.

The plans are ordered by preference and carry three placeholders:

| placeholder | meaning |
| --- | --- |
| `{input}` | the staged source file |
| `{output}` | the file the encoder writes |
| `{device}` | the render node of this host |

A plan that fails does not fail the job: the agent tries the next plan and
reports which one worked.

### `GET /health`

Answers without a token. It is what the operator — and the Hypergram
server — checks to see whether the agent is there.
