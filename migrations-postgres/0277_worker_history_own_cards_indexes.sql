-- GET /api/worker/history lists the job cards one worker finished in a range
-- (src/api/lib/worker-own-cards.ts). Neither half had an index: the pieces
-- scanned to him, and the finished day, which is filtered as
-- substr(completed_date, 1, 10) COLLATE "C".
-- Deploys do not replay this file; ensureWorkerPerfIndices in
-- src/api/lib/worker-perf.ts applies it at runtime.
CREATE INDEX IF NOT EXISTS idx_piece_pics_pic1 ON piece_pics (pic1_id) WHERE pic1_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_piece_pics_pic2 ON piece_pics (pic2_id) WHERE pic2_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_job_cards_completed_day ON job_cards ((substr(completed_date, 1, 10)) COLLATE "C");
