-- migrate:up
-- 0031_ai_analysis_queue.sql — the bookkeeping of the analysis queue.
--
-- A failed analysis is not the end of the story: the video may be fine and
-- the model may have been unlucky. The attempt counter says how many times a
-- video has been tried, and the next-attempt stamp says when it may be
-- tried again, so a failure is retried with a backoff instead of being a
-- dead letter that nothing ever picks up again.
--
-- The columns live on `images`, so a video carries its own queue state and
-- the reconciler can ask the library which videos still need an attempt
-- without a second table to keep in step with it.
--
-- The index is partial: only the failed videos are in it, and only they are
-- ever looked up by the next-attempt stamp.

ALTER TABLE images ADD COLUMN ai_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE images ADD COLUMN ai_next_attempt_at TEXT;

-- When the video was put in the queue.
--
-- The age of the queue is what an operator looks at: "the oldest video has
-- been waiting since Tuesday" is the sentence that says the queue stopped.
-- `ai_analyzed_at` cannot answer it — it is only written when an analysis
-- ends, and it is not written at all when a video is queued.
ALTER TABLE images ADD COLUMN ai_queued_at TEXT;

CREATE INDEX IF NOT EXISTS idx_images_ai_retry
  ON images (ai_next_attempt_at)
  WHERE media_type = 'video' AND ai_status = 'failed';

-- The sweep asks for the videos nobody has analysed yet, in id order:
--
--   SELECT id FROM images
--    WHERE media_type = 'video' AND is_deleted = false AND ai_status IS NULL
--    ORDER BY id ASC LIMIT 200
--
-- Without an index that matches the order, the planner walks the primary
-- key from the first video until it finds 200 that match — and the ones
-- nobody has analysed are scattered through the whole table, so it walked
-- 120 000 rows to find 200. The index holds them in id order, so the sweep
-- is a seek that stops at the first one.
CREATE INDEX IF NOT EXISTS idx_images_unanalyzed_video
  ON images (id)
  WHERE media_type = 'video' AND is_deleted = false AND ai_status IS NULL;

-- migrate:down

DROP INDEX IF EXISTS idx_images_unanalyzed_video;
DROP INDEX IF EXISTS idx_images_ai_retry;
ALTER TABLE images DROP COLUMN ai_queued_at;
ALTER TABLE images DROP COLUMN ai_next_attempt_at;
ALTER TABLE images DROP COLUMN ai_attempts;
