-- Backfill notes.content from notes.body for legacy rows missed by migration 003
-- (which erroneously checked WHERE content IS NOT NULL).
UPDATE notes
SET content = body
WHERE content IS NULL OR content = '';
