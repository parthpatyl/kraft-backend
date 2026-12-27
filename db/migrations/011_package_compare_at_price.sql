-- 011_package_compare_at_price.sql
-- Adds optional compare_at_price column to packages for strikethrough pricing and discount % calculation.

ALTER TABLE packages ADD COLUMN IF NOT EXISTS compare_at_price NUMERIC(12,2);
