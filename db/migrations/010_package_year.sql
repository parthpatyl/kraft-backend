-- 010_package_year.sql
-- Adds optional season/edition year badge column to packages.

ALTER TABLE packages ADD COLUMN IF NOT EXISTS year VARCHAR(20);
