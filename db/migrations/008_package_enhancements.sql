-- 008_package_enhancements.sql
-- Adds multi-currency support, special notes, visibility toggle, and structured days/nights to packages.

ALTER TABLE packages ADD COLUMN IF NOT EXISTS currency VARCHAR(3) NOT NULL DEFAULT 'INR';
ALTER TABLE packages ADD COLUMN IF NOT EXISTS special_notes TEXT;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS days INTEGER;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS nights INTEGER;
