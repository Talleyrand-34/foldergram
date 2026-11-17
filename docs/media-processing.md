---
title: Media Processing
description: Supported formats, derivative generation rules, and video playback strategy in Foldergram.
---

# Media Processing

Foldergram generates derivatives so feed and detail views can stay fast without
touching original files on every request. Depending on configuration, those
derivatives are either created during scans or lazily on first request and then
cached on disk.

## Supported formats

### Images

- `.jpg`
- `.jpeg`
- `.png`
- `.webp`
- `.gif`
- `.avif`

### Videos

- `.mp4`
- `.mov`
- `.m4v`
- `.webm`
- `.mkv`

## Output sizes

These values are defined in `server/src/utils/image-utils.ts`.

| Constant | Value | Used for |
| --- | --- | --- |
| `THUMBNAIL_SIZE` | `640` | Feed cards, folder grids, avatars, and video posters |
| `PREVIEW_MAX_WIDTH` | `1500` | Detail-view previews and transcodes |

## Derivative timing

`DERIVATIVE_MODE` controls when missing derivatives are created:

| Mode | Behavior |
| --- | --- |
| `eager` | Scans queue derivative generation during indexing. |
| `lazy` | Scans index metadata only. Missing thumbnails and previews are generated when `/thumbnails/...` or `/previews/...` is first requested. |

Lazy mode still writes the generated files to the configured derivative
directories, so subsequent requests use the cached file on disk. It also uses
the same media-specific generation rules as eager mode, including animated AVIF
preview generation.

## Scan-time media failures

`SCAN_MEDIA_ERROR_MODE` controls what happens when supported media reaches scan
processing but fails during stat, metadata, derivative generation, or
derivative-repair work.

| Mode | Behavior |
| --- | --- |
| `skip` | Report the failure, skip that file, continue scanning, and finish the run as `completed_with_errors`. |
| `fail` | Stop on the first such failure and mark the run as failed. |

In skip mode, Foldergram keeps a short admin-visible sample in SQLite and
writes the full per-run report under `<DATA_ROOT>/scan-errors/`.

This applies to supported image and video files that actually reach scan
processing. Unsupported extensions are still ignored earlier during discovery.

## Derivative mapping

Foldergram stores derivatives by stable asset key, not by source-relative path.
Thumbnails and previews share the same shard layout so a media item keeps the
same derivative location even when its source folder path changes.
The current layout uses a single shard segment based on the first two hex
characters of `asset_key`.

| Source media | Thumbnail output | Preview output |
| --- | --- | --- |
| Image | `.webp` | `.webp` |
| Video | `.webp` | direct original playback (compatible MP4) or `.mp4` transcode on lazy request |

Examples:

| Source | Thumbnail | Preview |
| --- | --- | --- |
| `trips/oslo/IMG_0001.jpg` | `ab/abcd1234....webp` | `ab/abcd1234....webp` |
| `trips/oslo/clip-01.mov` | `ef/ef01abcd....webp` | `ef/ef01abcd....mp4` |

Existing libraries are migrated in place on the next full scan after upgrade.
Old mirrored derivative paths keep working until that migration completes. If a
stored derivative path points at a missing file during the upgrade, Foldergram
keeps the last known-good path until the new target is repaired or regenerated.

## Image derivatives

Most images are processed with Sharp. Static AVIF files also stay on the Sharp path so transparency and regular image behavior are preserved.

### Thumbnail

- auto-rotated
- resized to width `640` without enlargement
- encoded as WebP with `quality: 82`

### Preview

- auto-rotated
- resized to width `1500` without enlargement
- encoded as WebP with `quality: 86`

## Animated AVIF handling

Animated AVIF image sequences are treated as images in the UI, not videos.

Foldergram uses:

- Sharp first for normal static AVIF image metadata
- `ffprobe` to identify animated AVIF image sequences when Sharp cannot decode them reliably
- `ffmpeg` to generate static WebP thumbnails and animated WebP previews for animated AVIF files

This hybrid path keeps static AVIF on the normal Sharp image pipeline while still supporting animated AVIF sequences that Sharp cannot decode reliably in the current runtime.

Existing libraries with already indexed AVIF files receive a one-time AVIF
metadata repair on the next successful full scan after upgrade. That pass
refreshes legacy animated flags and AVIF timestamp fallbacks for stored rows,
then stops re-reading unchanged AVIF files on later scans.

## Image detail source

`IMAGE_DETAIL_SOURCE` affects image detail pages only:

| Value | Behavior |
| --- | --- |
| `preview` | `/image/:id` uses the generated preview asset. |
| `original` | `/image/:id` uses `/api/originals/:id` for images. |

This setting does not change feed cards, folder grids, avatars, or any video
playback behavior.

## Video metadata

Videos are probed with `ffprobe`.

Foldergram reads:

- width and height
- duration
- creation timestamps when present
- container and codec details used to decide playback strategy

## Video thumbnail generation

Video thumbnails are generated with `ffmpeg`:

- `thumbnail` filter picks a representative frame
- the frame is resized to width `640`
- output is encoded as WebP

## Video preview generation

Foldergram skips MP4 preview transcoding during scans. Compatible originals are served directly for detail playback instead.

If a legacy-generated preview already exists on disk, it is used as the initial playback source and the `HD` toggle is offered when the original is higher resolution. Missing previews are not regenerated.

### A video without a preview still plays

A video whose preview was never generated is served from the original, in
both derivative modes:

| mode | what answers the preview URL |
| --- | --- |
| `lazy` | a redirect to `/api/originals/:id` |
| `eager` | a redirect to `/api/originals/:id` |

The original is streamed with range requests, so the browser plays it without
waiting for a transcode. The browser asks for the preview URL because that is
the URL the library hands out for every video, and the answer has to be the
media - not an error.

A derivative that is missing and does not belong to a video is a `404`. The
preview of an image is made during the scan, so a missing one means the
library does not know it.

The player in the browser has the same fallback: when the media cannot be
loaded from the preview URL, it asks for the original instead. Playback never
depends on a derivative being there.

When `DERIVATIVE_MODE=lazy` and a preview is explicitly requested, it is transcoded on demand with `ffmpeg` to:

- H.264 video
- AAC audio when audio is present
- `yuv420p`
- `+faststart`
- landscape-equivalent output up to `1280x720`
- portrait and square output that keeps the short edge at or below `720`
- even-numbered output dimensions for encoder compatibility

## Remote transcoding

A Foldergram server that runs in a container has no GPU and a handful of CPU
cores, and a video preview is a full transcode. The transcoder agent lets
the same recipes run on another host — one with a dedicated GPU.

The server keeps the recipes; the agent keeps the hardware. For every
derivative the server sends the agent an ordered list of encoder plans:

| plan | encoder | what it does |
| --- | --- | --- |
| 1 | `vaapi` | hardware decode and encode through the GPU of the agent |
| 2 | `software` | `libx264` on the CPU of the agent |

The agent runs the first plan its hardware supports and falls through to the
next one when a plan fails, so a codec the GPU cannot decode still gets
encoded by the CPU. The output of the plan that worked comes back as the
answer, so neither host needs a shared filesystem.

### Configuration

The **Settings page** is where the external transcoder is configured:
*Settings → General → External transcoder*. It holds:

| field | meaning |
| --- | --- |
| Use an external transcoder | the master switch; with it off everything runs here |
| Agent address | the base URL of the agent |
| Shared secret | the token the agent asks for; it never leaves the server |
| Encoder | `auto` lets the agent decide, `vaapi` and `software` force one |
| Largest source to send | sources above this size stay on this host; `0` sends everything |
| Work to send away | which kinds of derivative may leave the host |
| Fall back to this host | what happens when the agent cannot do the job |

The page also shows whether the agent answers, and with which encoder and
which GPU.

The environment variables are the starting point, not the source of truth.
A deployment that sets `FFMPEG_TRANSCODER_URL` works out of the box, and
the Settings page shows those values as the current configuration; from
there the administrator can turn the external transcoder off or move it.

| Variable | Default | Meaning |
| --- | --- | --- |
| `FFMPEG_TRANSCODER_MODE` | `local` | `local`, `remote` or `auto` |
| `FFMPEG_TRANSCODER_URL` | unset | Base URL of the agent |
| `FFMPEG_TRANSCODER_TOKEN` | unset | Shared secret |
| `FFMPEG_TRANSCODER_ENCODER` | `auto` | `auto`, `vaapi` or `software` |
| `FFMPEG_TRANSCODER_OPERATIONS` | `video-preview` | Which kinds may leave the host |
| `FFMPEG_TRANSCODER_FALLBACK` | `local` | `local` or `off` |
| `FFMPEG_TRANSCODER_MAX_UPLOAD_BYTES` | `536870912` | Sources above this stay local |

The agent itself is documented in [`services/transcoder/README.md`](https://github.com/foldergram/foldergram/blob/main/services/transcoder/README.md).

### Who goes first

The agent has a fixed number of slots and one queue, and the queue is shared
with the plugins: the AI analysis plugin sends its audio extractions as
`ai-audio` jobs, and there are tens of thousands of them in the backlog.

The work the gallery itself waits for goes first. The server marks its own
derivative jobs as high priority, and the agent gives the free slots to the
high priority jobs first, so a plugin that floods the agent can never hold
the thumbnails and previews a visitor is waiting for. The queue keeps its
arrival order inside a priority.

The agent reports the split in its health answer:

```json
{
  "concurrency": 2,
  "running": 1,
  "queued": 4,
  "queuedByPriority": { "high": 0, "normal": 4 }
}
```

### What is worth sending away

Only a video preview is sent by default. It is a full transcode, and on a
host without a GPU it is the slowest thing Foldergram does. A thumbnail is
a single frame: shipping the whole source to another machine costs more than
the frame is worth, so it stays local unless the Settings page says
otherwise.

A source larger than the upload limit also stays local.

### When the agent is down

A remote job that fails is retried with the local ffmpeg, so a dead agent
slows the derivatives down but never breaks them. The Settings page can turn
that fallback off to let the failure through instead.

The result is written to a temporary file and renamed afterwards, so an
interrupted job never leaves a half-written derivative behind.

## Direct-original video playback
Foldergram marks the original video as eligible for direct playback when all of these are true:

- the file extension is `.mp4`
- the container is compatible with MP4
- the video codec is H.264
- the pixel format is `yuv420p`
- the audio codec is AAC, or there is no audio track

When that happens:

- `playbackStrategy` is set to `original`
- the detail player uses the original as its primary playback source
- the `HD` toggle is offered when a generated preview exists at lower resolution
- feed cards continue to use the thumbnail poster; no preview stream is needed for cards

## GIF handling

GIF files are accepted as supported images, but derivatives are generated with
`animated: false`. In practice that means Foldergram treats GIF derivatives as
static image outputs, not animated preview pipelines.

## Timestamp sources

Foldergram resolves `taken_at` from the best available source:

- EXIF or embedded media metadata when available
- file modification time or first-seen timing when richer metadata is absent

Those timestamps influence:

- Recent feed ordering
- Moments eligibility
- Highlights fallback behavior

## Thumbnail-only rebuild

The thumbnail rebuild action:

- removes the thumbnail cache directory
- recreates it
- rebuilds thumbnails and video poster images for currently indexed media

It does not regenerate previews. In lazy mode it acts as a thumbnail and poster
prewarm only; preview generation still happens on demand.

## Why derivatives are sharded by asset key

Sharding keeps derivative directories small and decouples cache storage from the
gallery tree. That lets Foldergram:

- preserve the same thumbnail and preview paths when a media item is moved
- migrate existing derivatives in place instead of regenerating everything
- garbage-collect stale derivatives by indexed asset reference instead of by mirrored folder tree
