/**
 * The context of an analysis.
 *
 * A post is analysed alone the first time: the model sees the frames and the
 * transcript and nothing else. The next times it is analysed with the
 * context — what has been analysed before it, the taxonomy that exists, the
 * folders it belongs to.
 *
 * Retrieving that context is expensive, and it is the same for every post of
 * a pass. So it is retrieved **once** and kept as a snapshot: a snapshot is a
 * moment of the knowledge, and every run of the pass names the snapshot it
 * was analysed with. A run of yesterday was analysed with yesterday's
 * context, and that is what the record says.
 *
 * The snapshot is also what makes the knowledge grow: the next retrieval
 * holds everything the previous ones learned, plus whatever the analyses in
 * between added.
 */

import { createHash } from "node:crypto";

/** One domain of the taxonomy, with what is known about it. */
export interface ContextDomain {
  readonly name: string;
  readonly videoCount: number;
  readonly folderCount: number;
  readonly languages: string[];
}

/** Two domains that live together in the same posts. */
export interface ContextEdge {
  readonly source: string;
  readonly target: string;
  readonly weight: number;
}

/** What is known about a folder. */
export interface ContextFolder {
  readonly folderId: number;
  readonly name: string;
  readonly summary: string | null;
  readonly topDomains: string[];
  readonly language: string | null;
  readonly videoCount: number;
  readonly analyzedCount: number;
}

/**
 * Everything the analysis can know about the library at one moment.
 */
export interface AnalysisContext {
  /** When the context was taken. */
  readonly capturedAt: string;
  /** The taxonomy that exists. */
  readonly domains: ContextDomain[];
  /** Which domains live together. */
  readonly edges: ContextEdge[];
  /** The languages that are known. */
  readonly languages: string[];
  /** What is known about the folders. */
  readonly folders: ContextFolder[];
  /** How many posts have been analysed. */
  readonly analysedCount: number;
  /** How many posts are waiting. */
  readonly pendingCount: number;
}

/** A context that was retrieved and kept. */
export interface ContextSnapshot {
  readonly id: number;
  readonly kind: string;
  readonly contentHash: string;
  readonly createdAt: string;
  readonly domainCount: number;
  readonly languageCount: number;
  readonly folderCount: number;
  readonly analysedCount: number;
}

/** A snapshot with the context it holds. */
export interface ContextSnapshotWithBody extends ContextSnapshot {
  readonly context: AnalysisContext;
}

/**
 * The hash of a context.
 *
 * The same knowledge always hashes the same way, so two snapshots can be
 * told apart without comparing their bodies, and a run can name the context
 * it used even when the snapshot row is gone.
 */
export function hashContext(context: AnalysisContext): string {
  return createHash("sha256").update(stableStringify(canonicalContext(context))).digest("hex");
}

/**
 * The context in a fixed order.
 *
 * The order the rows came in is not part of the knowledge: the same domains
 * read with another query are the same knowledge, and they have to hash the
 * same way.
 */
function canonicalContext(context: AnalysisContext): AnalysisContext {
  const byName = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

  return {
    ...context,
    domains: [...context.domains].sort((left, right) => byName(left.name, right.name)),
    edges: [...context.edges].sort((left, right) =>
      byName(`${left.source}|${left.target}`, `${right.source}|${right.target}`)
    ),
    languages: [...context.languages].sort(byName),
    folders: [...context.folders].sort((left, right) => left.folderId - right.folderId)
  };
}

/**
 * The JSON of a value, with the keys in a fixed order.
 *
 * Two contexts that hold the same knowledge have to hash the same way, and
 * the order the rows came in cannot change that.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);

  return `{${entries.join(",")}}`;
}

/** How many domains the prompt names. */
const PROMPT_DOMAIN_LIMIT = 60;

/**
 * The context as the text the model sees.
 *
 * It is a digest: the taxonomy that exists, the languages, and the folder
 * the post belongs to. The whole snapshot would be too much text for the
 * price of the analysis, and the part that decides the answer is here.
 */
export function buildContextPrompt(
  context: AnalysisContext,
  options: { folderId?: number | null; maxDomains?: number } = {}
): string {
  const maxDomains = options.maxDomains ?? PROMPT_DOMAIN_LIMIT;

  const domains = [...context.domains]
    .sort((left, right) => right.videoCount - left.videoCount)
    .slice(0, maxDomains)
    .map((domain) => `- ${domain.name} (${domain.videoCount} videos)`)
    .join("\n");

  const folder =
    options.folderId === undefined || options.folderId === null
      ? null
      : (context.folders.find((entry) => entry.folderId === options.folderId) ?? null);

  const parts: string[] = [];

  parts.push(
    `Known taxonomy (${context.domains.length} domains, the ${maxDomains} most used):\n""" \n${domains || "(none yet)"}"""`
  );

  parts.push(`Known languages: ${context.languages.join(", ") || "(none yet)"}`);

  if (folder) {
    const top = folder.topDomains.join(", ");
    parts.push(
      `The folder this post belongs to: "${folder.name}"` +
        (folder.summary ? `\nWhat is known about it: ${folder.summary}` : "") +
        (top ? `\nIts most common domains: ${top}` : "") +
        `\nVideos: ${folder.analyzedCount} analysed of ${folder.videoCount}`
    );
  }

  parts.push(
    `Everything analysed so far: ${context.analysedCount} posts. ` +
      `Pick a domain from the taxonomy above when one fits; only propose a new one when none fits.`
  );

  return parts.join("\n\n");
}
