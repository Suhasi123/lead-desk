-- Enforce idempotency for public enquiries that include a submission_id.
-- Multiple NULL submission_id values remain allowed for legacy or direct callers.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads (submission_id)
  WHERE submission_id IS NOT NULL;
