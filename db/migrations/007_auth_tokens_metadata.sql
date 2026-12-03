-- 007_auth_tokens_metadata.sql
-- Add optional JSONB metadata column to auth_tokens (used for verified email_change requests)

ALTER TABLE auth_tokens
  ADD COLUMN IF NOT EXISTS metadata JSONB;
