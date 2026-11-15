/**
 * Analyzer — the AI pipeline per video.
 *
 * Differences from the original prototype:
 *   - Runs in-process (no separate script invocation)
 *   - Persists results via the storage module
 *   - Idempotent (skips if already analyzed at a newer mtime)
 *   - Times out per stage; surfaces structured errors so the worker can retry
 *   - Records per-stage timings + outcome to ai_analysis_events so we can
 *     tune the slow stages and watch error rates without leaving the box.
 *
 * Every stage reads its parameters from the stored configuration
 * (`config.ts`): which provider and model to use, how many frames to sample
 * and where, whether to transcribe the audio, whether to canonicalize the
 * domains, whether to write the caption back and whether to update the
 * knowledge graph. The defaults reproduce the original behaviour exactly.
 */

import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  chat,
  transcribe,
  RateLimitedError,
  UpstreamUnavailableError,
} from "./lib/litellm-client.js";
import { canonicalizePost, type VerifiedDecision } from "./canonicalize.js";
import { buildContextPrompt, type AnalysisContext } from "./context.js";
import { extractAudio, extractFramesAtPositions, probeVideo } from "./lib/ffmpeg.js";
import { readAiConfig } from "./configStore.js";
import {
  applyCanonicalization,
  bumpDomainEdges,
  bumpDomainNodes,
  getExistingDomainsForCanonicalization,
  getExistingLanguagesForCanonicalization,
  recomputeFolderRollup,
  recordAnalysisEvent,
  recordAnalysisRun,
  resolveAnalysisContext,
  saveAnalysis,
  updateCaptionIfNull,
} from "./storage.js";
import type { IndexedVideoAsset } from "../../../server/dist/plugins/types.js";
import { startAiAnalysisSpan } from "../../../server/dist/observability/telemetry.js";

const TMP_ROOT = process.env.AI_ANALYSIS_TMP ?? "/tmp/ai-analysis";

export interface AnalysisResult {
  imageId: number;
  status: "ok" | "skipped" | "failed";
  reason?: string;
  domains?: string[];
  tags?: string[];
  summary?: string;
  language?: string;
  sentiment?: string;
  transcript?: string;
  durationMs?: number;
}

export async function analyzeVideo(asset: IndexedVideoAsset): Promise<AnalysisResult> {
  const totalStart = Date.now();
  const tmpDir = join(TMP_ROOT, `an-${asset.imageId}-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });

  // The configuration decides what this run does. Reading it once here means
  // a change mid-run cannot make the stages disagree with each other.
  const config = await readAiConfig();
  const pipeline = config.pipeline;

  // Per-stage timers. Reset to 0 if a stage is skipped.
  const t = {
    frameExtractMs: 0,
    audioExtractMs: 0,
    whisperMs: 0,
    llmMs: 0,
  };
  let detectedLanguage: string | null = null;
  let domainsCount: number | null = null;
  /** The transcript of this run. It is kept with the run, so it lives here. */
  let transcript = "";
  let model = config.stages.vision.model || config.providers[0]?.defaultModel || "";
  /**
   * The provider the vision stage spends from. The usage limits are per
   * provider, so the events have to name it.
   */
  const visionProviderId = config.stages.vision.providerId;
  let inputTokens = 0;
  let outputTokens = 0;

  // The trace of this analysis. With telemetry off it does nothing, so it
  // costs one function call per video.
  const analysisTrace = startAiAnalysisSpan({
    imageId: asset.imageId,
    folderId: asset.folderId,
    providerId: visionProviderId,
    model: null
  });

  // How the analysis ended, for the trace. The metrics read it from the
  // event recorded below; the trace has to be told separately.
  const outcome = {
    value: "failed" as "completed" | "failed" | "skipped",
    errorKind: null as string | null
  };

  // The context of this run: the taxonomy that exists, the folders, and
  // what has been analysed before. When the pass has named a context, that
  // is the one, so every post of the pass is analysed with the same
  // knowledge.
  const { context, snapshotId, contentHash } = await resolveAnalysisContext(
    asset.contextId ?? null
  );

  // The configuration this run used, kept with the run: the model, the
  // parameters of the pipeline and the stages that ran.
  const parameters = {
    pipeline: config.pipeline,
    stages: {
      vision: {
        providerId: config.stages.vision.providerId,
        model: config.stages.vision.model,
        maxTokens: config.stages.vision.maxTokens,
        timeoutMs: config.stages.vision.timeoutMs,
        jsonMode: config.stages.vision.jsonMode
      },
      audio: {
        providerId: config.stages.audio.providerId,
        model: config.stages.audio.model,
        timeoutMs: config.stages.audio.timeoutMs
      },
      canonicalizer: {
        enabled: config.stages.canonicalizer.enabled,
        verify: config.stages.canonicalizer.verify
      },
      embed: {
        providerId: config.stages.embed.providerId,
        model: config.stages.embed.model,
        enabled: config.stages.embed.enabled
      }
    },
    context: {
      snapshotId,
      contentHash,
      domainCount: context.domains.length,
      languageCount: context.languages.length,
      folderCount: context.folders.length,
      analysedCount: context.analysedCount
    }
  };

  try {
    // ----- probe -----
    const info = await probeVideo(asset.absolutePath);

    if (info.duration <= 0) {
      outcome.value = "skipped";
      return { imageId: asset.imageId, status: "skipped", reason: "zero duration", durationMs: Date.now() - totalStart };
    }

    if (pipeline.minDurationSeconds > 0 && info.duration < pipeline.minDurationSeconds) {
      outcome.value = "skipped";
      return {
        imageId: asset.imageId,
        status: "skipped",
        reason: `shorter than the configured minimum (${pipeline.minDurationSeconds}s)`,
        durationMs: Date.now() - totalStart
      };
    }

    if (pipeline.maxDurationSeconds > 0 && info.duration > pipeline.maxDurationSeconds) {
      outcome.value = "skipped";
      return {
        imageId: asset.imageId,
        status: "skipped",
        reason: `longer than the configured maximum (${pipeline.maxDurationSeconds}s)`,
        durationMs: Date.now() - totalStart
      };
    }

    // ----- frame extraction -----
    {
      const t0 = Date.now();
      const framesDir = join(tmpDir, "frames");
      await mkdir(framesDir, { recursive: true });
      await extractFramesAtPositions(
        asset.absolutePath,
        pipeline.framePositions,
        framesDir,
        pipeline.frameWidth
      );
      t.frameExtractMs = Date.now() - t0;
      analysisTrace.stage("frames", t.frameExtractMs);
    }

    // ----- audio extraction + whisper transcription -----
    if (info.hasAudio && pipeline.extractAudio) {
      // The extraction is timed too: pulling the audio out of the video is
      // a real cost, and a stage that is not measured is a cost nobody sees.
      const a0 = Date.now();
      const audioPath = await extractAudio(asset.absolutePath, tmpDir);
      t.audioExtractMs = Date.now() - a0;
      analysisTrace.stage("audio", t.audioExtractMs);
      try {
        const w0 = Date.now();
        const r = await transcribe({ filePath: audioPath });
        transcript = r.text.trim();
        detectedLanguage = (r.raw as { language?: string }).language ?? "auto";
        t.whisperMs = Date.now() - w0;
        analysisTrace.stage("transcribe", t.whisperMs);
      } catch (e) {
        transcript = "";
        detectedLanguage = "unknown";
        // Audio is best-effort; vision alone can still produce a useful result.
        // Errors here will be reflected in the final 'failed' event below
        // only if no usable summary comes back.
      }
    } else {
      detectedLanguage = info.hasAudio ? "audio_disabled" : "no_audio";
    }

    // ----- LLM combined inference -----
    const positions = pipeline.framePositions
      .map((position) => `${Math.round(position * 100)}%`)
      .join(", ");
    const contextText = buildContextPrompt(context, { folderId: asset.folderId });
    const prompt = `You are a video librarian. You have ${pipeline.frameCount} frames (${positions} of a <1 minute video) AND an audio transcript. Produce STRICT JSON.

CONTEXT (what is already known about this library):
"""
${contextText}
"""

Audio transcript (may be empty if no speech):
"""
${transcript || "(no speech detected)"}
"""

Detected language: ${detectedLanguage}

Output JSON with this exact shape:
{
  "summary": "one sentence (≤120 chars) describing what this video is. CRITICAL: write this in the video's ORIGINAL language (the language of the audio transcript below). Do NOT translate to English.",
  "summary_en": "English translation of summary. If the source is already English, copy summary verbatim.",
  "summary_es": "Spanish translation of summary. If the source is already Spanish, copy summary verbatim.",
  "domains": ["slash notation: 'music/reggaeton', 'politics/france', 'films/scifi', etc. — write in the source language"],
  "tags": ["5-15 lowercase tags — names, places, brands, songs, events — write in the source language"],
  "language": "ISO 639-1 code of the SOURCE language (es, en, fr, de, ja, etc.), or 'unknown'",
  "sentiment": "one of: positive | negative | neutral | mixed | provocative | informative"
}

Pick domains from: arts/music, arts/film, arts/literature, comedy, education, finance, food, gaming, health, history, news, philosophy, politics, religion, science, sports, tech, travel, vlog + sub-genre/sub-region. Always at least one domain. At most 3.

REMINDER: 'summary' MUST be in the source language (matching the transcript). 'summary_en' is the English translation. 'summary_es' is the Spanish translation. Do not put English in 'summary' if the source is non-English.

Return ONLY the JSON object. No prose, no markdown.`;

    const framesDir = join(tmpDir, "frames");
    const frameNames = (await readdir(framesDir)).sort();
    const dataUrls: string[] = [];
    for (const n of frameNames) {
      const buf = await readFile(join(framesDir, n));
      dataUrls.push(`data:image/jpeg;base64,${buf.toString("base64")}`);
    }

    let llmResult;
    try {
      const llmStart = Date.now();
      llmResult = await chat({
        json: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              ...dataUrls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
            ],
          },
        ],
      });
      t.llmMs = Date.now() - llmStart;
      analysisTrace.stage("llm", t.llmMs);
      model = llmResult.model;
      inputTokens = llmResult.usage.prompt_tokens;
      outputTokens = llmResult.usage.completion_tokens;
    } catch (e) {
      // A rate limit or an upstream outage is not a failure of this video:
      // rethrow so the worker can pause the queue and retry later instead of
      // burning through the library marking every video failed.
      const upstreamKind =
        e instanceof UpstreamUnavailableError
          ? "upstream_unavailable"
          : e instanceof RateLimitedError
            ? "rate_limited"
            : null;
      await recordAnalysisEvent({
        eventType: "failed",
        imageId: asset.imageId,
        folderId: asset.folderId,
        providerId: visionProviderId,
        language: detectedLanguage,
        domainCount: null,
        timings: {
          durationMs: Date.now() - totalStart,
          frameExtractMs: t.frameExtractMs,
          audioExtractMs: t.audioExtractMs,
          whisperMs: t.whisperMs,
          llmMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          model,
        },
        errorKind: upstreamKind ?? "llm_request_failed",
        errorMessage: e instanceof Error ? e.message.slice(0, 500) : String(e).slice(0, 500),
      });
      outcome.errorKind = upstreamKind ?? "llm_request_failed";
      if (upstreamKind) throw e;
      await recordAnalysisRun({
        imageId: asset.imageId,
        folderId: asset.folderId,
        providerId: visionProviderId,
        model,
        status: "failed",
        parameters,
        contextId: snapshotId,
        contextHash: contentHash,
        summary: null,
        domains: null,
        tags: null,
        language: detectedLanguage,
        sentiment: null,
        transcript: transcript || null,
        durationMs: Date.now() - totalStart,
        inputTokens: 0,
        outputTokens: 0,
        errorKind: upstreamKind ?? "llm_request_failed",
        errorMessage: e instanceof Error ? e.message.slice(0, 500) : String(e).slice(0, 500)
      });
      return {
        imageId: asset.imageId,
        status: "failed",
        reason: e instanceof Error ? e.message : String(e),
        durationMs: Date.now() - totalStart,
      };
    }

    const parsed = parseJsonLenient<{
      summary: string;
      summary_en?: string;
      summary_es?: string;
      domains: string[];
      tags: string[];
      language: string;
      sentiment: string;
    }>(llmResult.content);
    if (!parsed) {
      await recordAnalysisEvent({
        eventType: "failed",
        imageId: asset.imageId,
        folderId: asset.folderId,
        providerId: visionProviderId,
        language: detectedLanguage,
        domainCount: null,
        timings: {
          durationMs: Date.now() - totalStart,
          frameExtractMs: t.frameExtractMs,
          audioExtractMs: t.audioExtractMs,
          whisperMs: t.whisperMs,
          llmMs: t.llmMs,
          inputTokens,
          outputTokens,
          model,
        },
        errorKind: "llm_json_parse_failed",
        errorMessage: llmResult.content.slice(0, 500),
      });
      outcome.errorKind = "llm_json_parse_failed";
      await recordAnalysisRun({
        imageId: asset.imageId,
        folderId: asset.folderId,
        providerId: visionProviderId,
        model,
        status: "failed",
        parameters,
        contextId: snapshotId,
        contextHash: contentHash,
        summary: null,
        domains: null,
        tags: null,
        language: detectedLanguage,
        sentiment: null,
        transcript: transcript || null,
        durationMs: Date.now() - totalStart,
        inputTokens,
        outputTokens,
        errorKind: "llm_json_parse_failed",
        errorMessage: llmResult.content.slice(0, 500)
      });
      return {
        imageId: asset.imageId,
        status: "failed",
        reason: "llm json parse failed",
        durationMs: Date.now() - totalStart,
      };
    }

    outcome.value = "completed";
    domainsCount = parsed.domains.length;
    detectedLanguage = parsed.language;

    // Canonicalization: laya maps the proposed domains onto the existing
    // taxonomy, then an AI check verifies the decision — laya can put a post
    // into a domain that is merely the closest one it was offered, and that
    // is a false positive worth catching. When nothing fits, the original
    // suggestion becomes a new domain instead of being forced into an
    // existing one.
    //
    // Best-effort: if laya is unreachable the raw suggestions stand.
    let canonicalDomains = parsed.domains;
    let canonicalLanguage: string | null = parsed.language;
    let canonicalDecisions: VerifiedDecision[] | null = null;
    if (config.stages.canonicalizer.enabled && config.stages.canonicalizer.url) {
      try {
        // The canonicalizer works with the same context as the analysis: the
        // taxonomy of that moment, not the one of today.
        const [existingDomains, existingLanguages] = await Promise.all([
          context.domains.length > 0
            ? Promise.resolve(
                context.domains.map((domain) => ({
                  name: domain.name,
                  videoCount: domain.videoCount
                }))
              )
            : getExistingDomainsForCanonicalization(),
          context.languages.length > 0
            ? Promise.resolve(context.languages)
            : getExistingLanguagesForCanonicalization()
        ]);
        const result = await canonicalizePost({
          imageId: asset.imageId,
          transcript,
          summary: parsed.summary,
          suggestedDomains: parsed.domains,
          suggestedLanguage: parsed.language,
          existingDomains,
          existingLanguages,
          verify: config.stages.canonicalizer.verify
        });

        // Only a canonicalizer that actually answered may change the domains.
        // When it is unreachable the raw suggestions stand — for a fresh
        // analysis that is the right answer, and it must never undo a
        // decision that was already made.
        if (result.ok && result.domains.length > 0) {
          canonicalDomains = result.domains;
          domainsCount = result.domains.length;
        }
        if (result.language) {
          canonicalLanguage = result.language;
        }
        if (result.ok) {
          canonicalDecisions = result.decisions;
        }
      } catch (e) {
        console.error('[ai-analysis] laya canonicalization failed:',
          e instanceof Error ? e.message : String(e));
      }
    }

    await saveAnalysis(asset.imageId, asset.mtimeMs, {
      summary: parsed.summary,
      summaryEn: parsed.summary_en?.trim() || null,
      summaryEs: parsed.summary_es?.trim() || null,
      domains: parsed.domains,
      tags: parsed.tags.map((t) => t.toLowerCase()),
      language: parsed.language,
      sentiment: parsed.sentiment,
      transcript,
      detectedLanguage,
      model: llmResult.model,
      usageTokens: llmResult.usage.total_tokens,
    });

    // Backfill the post's user-visible caption when it's empty. The analyzer
    // never overwrites a manual edit — users who want a fresh AI description
    // can clear the caption in the post viewer and re-trigger analysis.
    if (pipeline.writeCaption) {
      await updateCaptionIfNull(asset.imageId, parsed.summary);
    }

    // Roll up into folder knowledge + bump the domain graph. These are
    // best-effort — a failure here must not fail the analysis. We now use
    // the canonicalized names from laya rather than the LLM's raw output.
    if (pipeline.updateKnowledgeGraph) {
      try {
        await bumpDomainNodes(canonicalDomains, canonicalLanguage);
        await bumpDomainEdges(canonicalDomains);
        await recomputeFolderRollup(asset.folderId);
        if (canonicalDecisions && canonicalDecisions.length > 0) {
          await applyCanonicalization(
            asset.imageId,
            canonicalDomains,
            canonicalLanguage,
            JSON.stringify(canonicalDecisions)
          );
        }
      } catch (e) {
        // Logged but not fatal — knowledge graph maintenance is a background concern.
        console.error('[ai-analysis] knowledge graph update failed:',
          e instanceof Error ? e.message : String(e));
      }
    }

    await recordAnalysisEvent({
      eventType: "completed",
      imageId: asset.imageId,
      folderId: asset.folderId,
      providerId: visionProviderId,
      language: detectedLanguage,
      domainCount: domainsCount,
      timings: {
        durationMs: Date.now() - totalStart,
        frameExtractMs: t.frameExtractMs,
        audioExtractMs: t.audioExtractMs,
        whisperMs: t.whisperMs,
        llmMs: t.llmMs,
        inputTokens,
        outputTokens,
        model,
      },
      errorKind: null,
      errorMessage: null,
    });

    // The analysis is kept: what it was, with which model, with which
    // parameters and with which context. The next analysis of this post is
    // added to the same history.
    await recordAnalysisRun({
      imageId: asset.imageId,
      folderId: asset.folderId,
      providerId: visionProviderId,
      model,
      status: "ok",
      parameters,
      contextId: snapshotId,
      contextHash: contentHash,
      summary: parsed.summary,
      summaryEn: parsed.summary_en?.trim() || null,
      summaryEs: parsed.summary_es?.trim() || null,
      domains: canonicalDomains,
      tags: parsed.tags.map((t) => t.toLowerCase()),
      language: canonicalLanguage,
      sentiment: parsed.sentiment,
      transcript: transcript || null,
      durationMs: Date.now() - totalStart,
      inputTokens,
      outputTokens,
      errorKind: null,
      errorMessage: null
    });

    return {
      imageId: asset.imageId,
      status: "ok",
      domains: parsed.domains,
      tags: parsed.tags,
      summary: parsed.summary,
      language: parsed.language,
      sentiment: parsed.sentiment,
      transcript,
      durationMs: Date.now() - totalStart,
    };
  } catch (e) {
    // Rate-limit and upstream-outage errors must propagate to the worker so
    // it can pause the queue; they are not a "failed" outcome for the video.
    if (e instanceof RateLimitedError) {
      console.log(`[ai-analysis] rate-limited during id=${asset.imageId}: ${e.message}`);
      outcome.errorKind = "rate_limited";
      throw e;
    }
    if (e instanceof UpstreamUnavailableError) {
      console.log(`[ai-analysis] upstream unavailable during id=${asset.imageId}: ${e.message}`);
      outcome.errorKind = "upstream_unavailable";
      throw e;
    }
    await recordAnalysisEvent({
      eventType: "failed",
      imageId: asset.imageId,
      folderId: asset.folderId,
      providerId: visionProviderId,
      language: detectedLanguage,
      domainCount: domainsCount,
      timings: {
        durationMs: Date.now() - totalStart,
        frameExtractMs: t.frameExtractMs,
        audioExtractMs: t.audioExtractMs,
        whisperMs: t.whisperMs,
        llmMs: t.llmMs,
        inputTokens,
        outputTokens,
        model,
      },
      errorKind: "unexpected_exception",
      errorMessage: (e instanceof Error ? e.message : String(e)).slice(0, 500),
    });
    outcome.errorKind = "unexpected_exception";
    await recordAnalysisRun({
      imageId: asset.imageId,
      folderId: asset.folderId,
      providerId: visionProviderId,
      model,
      status: "failed",
      parameters,
      contextId: snapshotId,
      contextHash: contentHash,
      summary: null,
      domains: null,
      tags: null,
      language: detectedLanguage,
      sentiment: null,
      transcript: transcript || null,
      durationMs: Date.now() - totalStart,
      inputTokens,
      outputTokens,
      errorKind: "unexpected_exception",
      errorMessage: (e instanceof Error ? e.message : String(e)).slice(0, 500)
    });
    return {
      imageId: asset.imageId,
      status: "failed",
      reason: e instanceof Error ? e.message : String(e),
      durationMs: Date.now() - totalStart,
    };
  } finally {
    analysisTrace.finish(outcome.value, { errorKind: outcome.errorKind, model: model || null });
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Reads the JSON the model answered with, being forgiving about how.
 *
 * The model usually answers with the JSON it was asked for, but it does
 * not always: it may wrap it in a code fence, add a word before it, or -
 * when it thinks too long and hits the output limit - leave it cut in the
 * middle of a sentence. A truncated answer is still worth most of its
 * content: the summary and the domains are usually at the beginning.
 *
 * So the text is read in three steps: as it is, then the object inside it,
 * and then - if it was cut off - with the open string and braces closed.
 */
export function parseJsonLenient<T>(raw: string): T | null {
  if (!raw) return null;
  const stripped = raw
    .replace(/^```(?:json)?\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim();

  try {
    return JSON.parse(stripped) as T;
  } catch {
    // Not JSON on its own: the object may be inside a longer answer.
  }

  const match = stripped.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]) as T;
    } catch {
      // Not a complete object either.
    }
  }

  const repaired = repairTruncatedJson(stripped);
  if (repaired === null) return null;

  try {
    return JSON.parse(repaired) as T;
  } catch {
    return null;
  }
}

/**
 * Closes a JSON object that was cut off.
 *
 * The answer was stopped in the middle of a string or an object: the open
 * parts are closed, and a dangling comma is dropped. What came before the
 * cut is kept, which is most of the answer: the summary and the domains
 * are at the beginning, and they are what the answer is for.
 */
function repairTruncatedJson(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;

  let repaired = raw.slice(start);

  // Where does the text end: inside a string, or between values?
  let inString = false;
  let escaped = false;

  for (const char of repaired) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
    }
  }

  // Close the string that was left open.
  if (inString) repaired += '"';

  // Drop the comma that would be dangling after it.
  repaired = repaired.replace(/,\s*$/, "");

  // Close the brackets and braces that were left open.
  const openBrackets = (repaired.match(/\[/g) ?? []).length - (repaired.match(/\]/g) ?? []).length;
  const openBraces = (repaired.match(/\{/g) ?? []).length - (repaired.match(/\}/g) ?? []).length;

  repaired += "]".repeat(Math.max(0, openBrackets));
  repaired += "}".repeat(Math.max(0, openBraces));

  return repaired;
}
