---
title: The context of an analysis
description: How a post is analysed with the context of the library, and how every analysis is kept.
---

# The context of an analysis

A post is analysed twice: once alone, and once with the context.

The first analysis sees the frames and the transcript and nothing else. It
picks a domain out of the air — it cannot know that this library files its
music under `arts/music/reggaeton` and not under `music/reggaeton`, because
that is what the other posts were filed under.

The second analysis sees the context: the taxonomy that exists, the folders
and what is known about them, everything that was analysed before it. The
post is filed in the library it is in, not in a library of its own.

## The context is retrieved once

The context is the same for every post of a pass, and retrieving it is not
cheap: it reads the taxonomy, the languages, the folders and the counts. So
it is retrieved **once** and kept as a snapshot.

A snapshot is a moment of the knowledge:

```
POST /api/plugins/ai-analysis/context/capture
```

The snapshot becomes the context the next analyses use, so every post of the
pass is analysed with the same knowledge — and the answers of the pass can
be compared with each other.

The snapshot is kept in `ai_context_snapshots`, with a hash of its contents.
The same knowledge always hashes the same way, so a snapshot that holds what
another one already holds is not stored twice.

## The re-analysis

The re-analysis puts the posts that were analysed in a queue of their own.
They do **not** go back into the normal queue: the fresh posts come first,
and the re-analysis waits until there is nothing else left to analyse.

The posts keep their analysis while they wait, so the library never shows an
empty post because of a pending pass.

```
POST /api/plugins/ai-analysis/reanalyze
```

| Field | Meaning |
| --- | --- |
| `folderId` | Only this folder. Omit it for the whole library. |
| `limit` | How many posts to queue. Omit it for all of them. |
| `captureContext` | `false` to re-analyse with the context that is already active. |

## Before it happens: is the library known?

The re-analysis is the pass that gives every post the context of the library
it is in. It only makes sense when the library **is** known — so the pass
does not start when something is missing. The readiness is checked first:

```
GET /api/plugins/ai-analysis/context/readiness
```

| Check | Blocks the pass? | What it means |
| --- | --- | --- |
| `backlog` | yes | Every video has been analysed. While one is waiting, the pass would analyse a post against a library that is still changing. |
| `failures` | yes | No video failed. A failed video is not an analysed one. |
| `synonyms` | yes | No alias waits for a decision. The taxonomy has to be settled before the pass files every post with it. |
| `canonicalizer` | yes | The canonicalizer is on. Without it the pass would file the posts without the context. |
| `rollups` | no | The folders know about the analysed posts. |
| `taxonomy` | no | How many domains and languages the context holds. |

When something blocks the pass, the answer says what:

```json
{
  "ready": false,
  "message": "the re-analysis needs the library to be fully analysed and the taxonomy to be settled",
  "blocking": ["1,234 video(s) are still waiting to be analysed"],
  "checks": [ ... ]
}
```

So the re-analysis is triggered once, when the library is analysed — and it
can be triggered again later, when there is more to know.

## Every analysis is kept

The history is what makes the knowledge grow. Every analysis of a post adds
a row to `ai_analysis_runs`, and the row says:

- **how many times** the post has been analysed — the run number, the first
  analysis is 1;
- **with which model** — the provider and the model that answered;
- **with which parameters** — the configuration of that run: the frames, the
  stages that ran, the timeouts, everything;
- **with which context** — the snapshot and its hash;
- **and what it found** — the summary, the domains, the tags, the language,
  the sentiment and the transcript.

Nothing is overwritten. The post shows the last analysis; the history holds
all of them.

```
GET /api/plugins/ai-analysis/runs/:imageId
```

The answer carries the number of analyses and the runs themselves, oldest
first.

## Reading the history

```bash
curl -s localhost:4141/api/plugins/ai-analysis/runs/60173 | jq '.analysisCount, .runs[] | {runNumber, model, status, contextHash}'
```

A run with a different `contextHash` was analysed with different knowledge.
That is the difference between the first analysis and the re-analysis, and
it is visible in the record.

## The context in the prompt

The context the model sees is a digest, not the whole snapshot: the taxonomy
that exists, the languages, and the folder the post belongs to. The whole
snapshot would cost more tokens than the analysis itself, and the part that
decides the answer is in the digest.

The canonicalizer works with the same context: the taxonomy of that moment,
not the taxonomy of today. That is what makes the answers of a pass
comparable.

## What the snapshot holds

The retrieval is trimmed to what can be used:

| Part | Kept | Why |
| --- | --- | --- |
| The domains | the 500 most used | The canonicalizer is offered a list, not a library |
| The folders | the 1 000 with the most analysed videos | A folder with three videos says nothing about the library |
| The languages | all of them | There are few, and they all matter |
| The counts | all of them | The numbers are what the operator reads |

The counts are the whole truth: a snapshot of a library with 7 000 domains
says so, even when it carries the 500 that the analysis can use.

## Without a snapshot

The first analysis of a post needs no context to be retrieved: the live
context is used, and it is kept for a few minutes, so it is retrieved once
and not once per post. The run records its hash, so even that analysis says
which knowledge it was made with.

## The tables

| Table | What it holds |
| --- | --- |
| `ai_context_snapshots` | The context, retrieved once for a pass, with its hash |
| `ai_analysis_runs` | One row per analysis: the run number, the model, the parameters, the context and what it found |
| `ai_reanalysis_queue` | The posts that wait for the re-analysis, with the context of their pass |

All of them are append-only. The pruning of the history is up to the operator.

## Where the code is

| File | What is in it |
| --- | --- |
| `plugins/ai-analysis/src/context.ts` | The shape of the context, its hash and the digest the model sees |
| `plugins/ai-analysis/src/storage.ts` | The retrieval of the context, the snapshots and the history |
| `plugins/ai-analysis/src/analyzer.ts` | The analysis with the context, and the record of the run |
| `plugins/ai-analysis/src/api.ts` | The routes of the context, the re-analysis and the history |

## See also

The plan for the next plugin — one that analyses the music, and relates the
posts that share a song — is in
[`docs/plans/analysis-passes-and-relations.md`](./plans/analysis-passes-and-relations.md).
