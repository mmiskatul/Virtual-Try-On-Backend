-- Extra credits: try-ons an admin grants on top of a plan's monthly allowance. Everyone starts at zero.
-- "credit_source" records which of the two paid for each try-on, so a failed one is given back to the right place.
-- Adds two columns with defaults, changes no existing values, and is safe to run more than once.
-- The backend also runs these two statements at startup (src/infrastructure/sql_schema.ts).
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "extra_credits" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "usage_ledger" ADD COLUMN IF NOT EXISTS "credit_source" VARCHAR(16) NOT NULL DEFAULT 'ALLOWANCE';
