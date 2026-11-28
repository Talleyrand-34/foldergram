# Proposal: analysis passes and the relations between posts

## The problem

There will be another plugin: one that analyses the **music** of a reel —
which song it is, who made it, what it sounds like. And when it lands, the
posts that have the same song have to be **related**.

That second plugin is not a copy of the first one, and today it would have
to be. Everything the AI analysis plugin owns is in its own name:

| Today | Owned by `ai-analysis` |
| --- | --- |
| The history of the analyses | `ai_analysis_runs` |
| The context of a pass | `ai_context_snapshots` |
| The posts that wait for the re-analysis | `ai_reanalysis_queue` |
| The state of every post | `images.ai_status` and 13 more `ai_*` columns |
| The taxonomy | `ai_domain_nodes`, `ai_domain_edges` |
| The folders | `ai_folder_rollup` |
| The aliases to decide | `ai_synonym_pending` |
| The events | `ai_analysis_events` |

A music plugin would need `music_analysis_runs`,
`music_context_snapshots`, `music_reanalysis_queue`, `images.music_status`
and `images.music_song`, and a copy of the machinery that retrieves a
context once, hashes it, queues a re-analysis and refuses one that is not
ready. That is a lot of duplication for something that is exactly the same
shape.

And the duplication is not the worst of it. The thing the music plugin
actually needs — **relating the posts that share a song** — has no home at
all. The AI plugin relates the posts that share a *domain* with its own
two tables (`ai_domain_nodes`, `ai_domain_edges`), and the music plugin
would relate the posts that share a *song* with two more. Two graphs, two
queries, and no way to ask "which posts are about this artist, and how are
they connected to the ones under this domain?"

## The shape that solves both

The two things the plugins share are not "the AI analysis" and "the music
analysis". They are:

1. **An analysis pass** — a set of posts, analysed with one configuration
   and one context, every analysis kept with what it was made with.
2. **An entity** — a thing a post carries: a domain, a song, an artist, a
   place. The posts that carry it are related to each other by that fact.

Both are worth having once, in the server, and both are worth having with
the *right* shape from the start.

### The analysis core moves to the server

Everything about the pass becomes a server concern, namespaced by the plugin
that owns it:

| Today | Becomes |
| --- | --- |
| `ai_analysis_runs` | `analysis_runs (plugin, image_id, run_number, …)` |
| `ai_context_snapshots` | `analysis_context_snapshots (plugin, content_hash, payload, …)` |
| `ai_reanalysis_queue` | `analysis_reanalysis_queue (plugin, image_id, context_id, …)` |
| `images.ai_status` | `analysis_state (plugin, image_id, status, …)` |
| the readiness checks | the plugin registers its own; the server runs them |

The plugin keeps what is really its own: the prompt, the model calls, the
canonicalizer, and the shape of what it found.

### The entities relate the posts

One graph, with the kind of thing as part of the key:

```
analysis_entities        (plugin, kind, identity, name, attributes, …)
analysis_entity_posts    (plugin, entity_id, image_id, confidence, …)
analysis_entity_relations(plugin, source_id, target_id, weight, …)
```

The AI plugin's domains become entities of the kind `domain`; the music
plugin's songs become entities of the kind `song`. **The posts that share a
song are related by the second table**, and the posts that share a domain by
the same one.

The third table is the co-occurrence — the domains that live together, the
songs that live together — and it is the same table for both.

#### The identity is not the name

A song is not its name. Two reels can carry "Tití Me Preguntó" and
"Bad Bunny - Tití Me Preguntó" and be the same song, and a name can change
when the canonicalizer decides what the real name is.

So an entity has an **identity** (what makes it the same thing) and a
**name** (how it is shown). For a domain the identity is its slug; for a
song it is the fingerprint of the audio. The name can be corrected later
without breaking the relation.

```sql
CREATE TABLE analysis_entities (
  id BIGSERIAL PRIMARY KEY,
  plugin TEXT NOT NULL,
  kind TEXT NOT NULL,
  -- What makes it the same thing: the slug of a domain, the fingerprint
  -- of a song. It does not change.
  identity TEXT NOT NULL,
  -- How it is shown. The canonicalizer may correct it.
  name TEXT NOT NULL,
  -- Whatever the plugin knows about it: the album, the genre, the frames.
  attributes TEXT,
  seen_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (plugin, kind, identity)
);

CREATE TABLE analysis_entity_posts (
  plugin TEXT NOT NULL,
  entity_id BIGINT NOT NULL REFERENCES analysis_entities(id) ON DELETE CASCADE,
  image_id BIGINT NOT NULL,
  -- How sure the analysis is: the confidence of the fingerprint, the
  -- confidence of the canonicalizer.
  confidence REAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (plugin, entity_id, image_id)
);

CREATE TABLE analysis_entity_relations (
  plugin TEXT NOT NULL,
  source_id BIGINT NOT NULL REFERENCES analysis_entities(id) ON DELETE CASCADE,
  target_id BIGINT NOT NULL REFERENCES analysis_entities(id) ON DELETE CASCADE,
  weight INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (plugin, source_id, target_id)
);
```

The relation between two posts is then one join:

```sql
-- the posts that carry the same song
SELECT other.image_id
  FROM analysis_entity_posts mine
  JOIN analysis_entity_posts other
    ON other.entity_id = mine.entity_id AND other.image_id > mine.image_id
 WHERE mine.plugin = 'music-analysis'
   AND mine.entity_id = $song;
```

And the same join answers "which posts are about this artist **and** under
this domain", because the entities of the two plugins live in the same
table.

### The context of a pass includes the relations

This is the part that makes the second plugin worth having. The context of
a post is not only the taxonomy — it is also **the posts that are related
to it**:

> the song of this reel is also in 14 other posts, and those posts were
> filed as `arts/music/reggaeton` and `vlog`

So the context builder of a plugin receives the entities and the relations,
not just the names. The music plugin would ask for:

- the known songs (to canonicalize the name of the song it found),
- the songs of the related posts (the same fingerprint in other posts),
- what is known about the songs themselves (the artist, how often it
  appears).

And the AI plugin's context would ask for the same thing about the
domains.

### The audio is extracted once

The AI plugin already extracts the audio of the video for the
transcription. The music plugin needs the same audio for the fingerprint.
Extracting it twice means decoding the video twice, and the video is on a
NAS.

The extraction is a server service (`server/src/services/transcoder`), so
the plan is small: the server keeps the extracted audio for a few minutes,
keyed by the path and the mtime, and the second plugin that asks for it
gets the file that is already there. The fingerprint of the song is
computed from that file.

## The state leaves `images`

The per-plugin state moves out of the wide `images` table:

```sql
CREATE TABLE analysis_state (
  plugin TEXT NOT NULL,
  image_id BIGINT NOT NULL,
  -- pending | running | ok | failed | skipped
  status TEXT NOT NULL,
  error TEXT,
  analysed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (plugin, image_id)
);
```

Two things come out of it:

1. **The plugin does not own columns of `images`.** The music plugin does
   not add `images.music_song` and `images.music_artist`; it writes its
   entities and its state. The `images` table stops growing with every
   plugin.
2. **The claim stops fighting the analysis.** This is the one that costs
   the most today: the claim writes `ai_status` and the analysis writes
   `ai_summary`, `ai_transcript` and the rest — and both write the same
   row, so they wait for each other. On the production host the claim was
   the worst statement in the library: **2.6 s on average and 80 s at
   worst**. With the state in its own narrow table the claim is a hot
   update of a small row and the analysis no longer waits for it.

The `ai_*` columns that hold the *result* (the summary, the transcript, the
domains) stay where they are for now: they are read by the feed and the
search, and moving them is a bigger change. What moves is the state.

## The phases

### Phase 1 — the core, in the server (a day)

The tables above, the server service that owns them, and the AI plugin
using it:

- `analysis_runs`, `analysis_context_snapshots`, `analysis_reanalysis_queue`,
  `analysis_state` — with the data of the tables they replace moved into
  them and the old ones dropped.
- `server/src/analysis/` — the store, the registry and the readiness, all
  namespaced by the plugin.
- The plugin context grows one thing: `ctx.analysis` — the handle a plugin
  uses to record a run, to resolve a context and to queue a re-analysis.
- The AI plugin keeps its own tables for the taxonomy for now
  (`ai_domain_nodes`, `ai_domain_edges`, `ai_folder_rollup`), because they
  are its own business and they are read by the existing UI.

### Phase 2 — the entities (a day)

- `analysis_entities`, `analysis_entity_posts`, `analysis_entity_relations`.
- The domain graph moves into them as the kind `domain`, and the queries
  that read `ai_domain_nodes` are rewritten.
- The folder rollup stays as it is for now: it is a rollup, not a relation.

### Phase 3 — the music plugin (the work itself)

- It registers itself: the namespace `music-analysis`, the kinds it writes
  (`song`, `artist`), how it builds its context and what has to be true
  before a re-analysis of it may happen.
- It identifies the song from the audio the server already extracted.
- The posts that share a song are related by the model above.

### Phase 4 — the related posts, in the interface (a day)

- A route that answers "the posts that carry this entity", and one that
  answers "the posts related to this post" — over both kinds, so the
  post viewer can say "the same song, the same artist, the same domain".
- The knowledge view of the settings page grows from "the domains" to "the
  entities".

## The decisions that need your call

| # | The question | What I would answer |
| --- | --- | --- |
| 1 | Do the domains become entities now (phase 2), or does the music plugin get its own tables and the domains stay? | **Move them.** Two graphs that cannot talk to each other is the thing this proposal is about. |
| 2 | Does the music plugin replace the transcription, or sit beside it? | **Beside it.** The words and the song are different answers, and both are wanted. The transcription is also what the search uses. |
| 3 | Is the fingerprint of the song computed by the server or by the plugin? | **The plugin**, with the audio from the server. The fingerprint needs a model, and the models belong to the plugins. |
| 4 | Is the relation between the posts stored, or computed when it is asked? | **Stored.** The relation of two posts that share a song does not change unless one of them is analysed again. |
| 5 | Does the re-analysis of the music plugin wait for the AI analysis to be finished? | **They are independent.** Each plugin has its own queue and its own readiness. The music plugin does not wait for the domains to be settled, and the other way round. |

## The numbers this is based on

On the production host (CT &lt;id&gt;), at the time of writing:

| | |
| --- | --- |
| The library | 129.753 images, of which 74.623 are videos |
| The AI analysis | 47.325 analysed, 17.355 waiting, 1.980 failed |
| The taxonomy | 8.557 domains, 50 languages |
| The claims | 2.6 s on average and **80 s at worst** — the same row, written twice |
| The state of a post | 14 columns of `images` that only the AI plugin reads |
| The tables of the AI plugin | 8 |

And the reason the relations matter, in the library as it is: 47.325 analysed
posts spread over 8.557 domains, and the domains that live together are
already recorded as `ai_domain_edges`. A song is one more thing that lives
in several posts — and the posts that share it are the ones a person wants
to see next to each other.
