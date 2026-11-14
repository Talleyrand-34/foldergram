-- migrate:up
-- 0029_analysis_runs.sql — the history of the analyses, and the context they used.
--
-- A post is analysed more than once: the first time it is analysed alone, and
-- the next times it is analysed with the context of everything that was
-- analysed before it. To know how a post was analysed — with which model,
-- with which parameters and with which context — and to be able to analyse it
-- again, every analysis is kept:
--
--   ai_context_snapshots  the context, retrieved once for a whole pass. It is
--                         a snapshot: the answers of the model are compared
--                         with the context of that moment, not with the
--                         context of today.
--   ai_analysis_runs      one row per analysis of a post. The table is
--                         append-only: the history grows, and every run adds
--                         what was learned.
--
-- The run number is the N-th analysis of that post, so the history reads as
-- a sequence. The parameters and the context are stored as JSON, because
-- they are the whole configuration of that moment and they do not fit in
-- columns.

CREATE TABLE IF NOT EXISTS ai_context_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- What the snapshot holds. 'full' is the complete retrieval.
  kind TEXT NOT NULL DEFAULT 'full',
  -- The context itself, as JSON.
  payload TEXT NOT NULL,
  -- A hash of the context: two snapshots with the same hash hold the same
  -- knowledge, and a run can name the context it used even when the
  -- snapshot row is gone.
  content_hash TEXT NOT NULL,
  domain_count INTEGER NOT NULL DEFAULT 0,
  language_count INTEGER NOT NULL DEFAULT 0,
  folder_count INTEGER NOT NULL DEFAULT 0,
  analysed_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_context_snapshots_created_at
  ON ai_context_snapshots (created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_context_snapshots_hash
  ON ai_context_snapshots (content_hash);

CREATE TABLE IF NOT EXISTS ai_analysis_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The post that was analysed.
  image_id INTEGER NOT NULL,
  folder_id INTEGER,
  -- The N-th analysis of that post. The first one is 1.
  run_number INTEGER NOT NULL,
  provider_id TEXT,
  model TEXT,
  -- 'ok' | 'failed' | 'skipped'.
  status TEXT NOT NULL,
  -- The configuration of this run, as JSON: the model, the parameters of
  -- the pipeline and the stages that ran.
  parameters TEXT,
  -- The context this run was analysed with.
  context_id INTEGER,
  context_hash TEXT,
  -- What the analysis found. The knowledge grows with every run.
  summary TEXT,
  summary_en TEXT,
  summary_es TEXT,
  domains TEXT,
  tags TEXT,
  language TEXT,
  sentiment TEXT,
  transcript TEXT,
  duration_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  error_kind TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The history of a post, in order.
CREATE INDEX IF NOT EXISTS idx_ai_analysis_runs_image
  ON ai_analysis_runs (image_id, run_number);
CREATE INDEX IF NOT EXISTS idx_ai_analysis_runs_created_at
  ON ai_analysis_runs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_analysis_runs_context
  ON ai_analysis_runs (context_id) WHERE context_id IS NOT NULL;

-- migrate:down

DROP INDEX IF EXISTS idx_ai_analysis_runs_context;
DROP INDEX IF EXISTS idx_ai_analysis_runs_created_at;
DROP INDEX IF EXISTS idx_ai_analysis_runs_image;
DROP TABLE IF EXISTS ai_analysis_runs;

DROP INDEX IF EXISTS idx_ai_context_snapshots_hash;
DROP INDEX IF EXISTS idx_ai_context_snapshots_created_at;
DROP TABLE IF EXISTS ai_context_snapshots;
