-- 009_package_cities.sql
-- Adds cities array column to packages for destination city capsules.

ALTER TABLE packages ADD COLUMN IF NOT EXISTS cities TEXT[] DEFAULT '{}';
