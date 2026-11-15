-- migrate:up
-- 0030_reanalysis_queue.sql — the posts that wait for the re-analysis.
--
-- A post is re-analysed when the whole library has been analysed: the
-- re-analysis is the pass that gives every post the context of the library
-- it is in. Until then the re-analysis does not happen — the fresh posts
-- come first.
--
-- So the posts of a re-analysis are not put back into the normal queue. They
-- wait here, and the worker only takes them when there is nothing else left
-- to analyse. The post keeps its analysis until the re-analysis replaces it,
-- so the library never shows an empty post because of a pending pass.
--
-- The context the pass was made with is kept with the queue: every post of
-- the pass is analysed with the same knowledge, even if a new context is
-- captured in the meantime.

CREATE TABLE IF NOT EXISTS ai_reanalysis_queue (
  -- The post that waits.
  image_id INTEGER PRIMARY KEY,
  -- The context the pass is made with.
  context_id INTEGER,
  -- Who asked for it.
  requested_by TEXT,
  requested_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_reanalysis_queue_context
  ON ai_reanalysis_queue (context_id) WHERE context_id IS NOT NULL;

-- migrate:down

DROP INDEX IF EXISTS idx_ai_reanalysis_queue_context;
DROP TABLE IF EXISTS ai_reanalysis_queue;
