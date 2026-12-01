-- The month (Bangladesh time, "YYYY-MM") that subscriptions.try_on_used counts, so it can start again each month.
-- Empty means "not known yet": the backend then keeps the current count and treats it as this month's.
-- Adds one column with a default, changes no existing values, and is safe to run more than once.
-- The backend also runs this statement at startup (src/infrastructure/sql_schema.ts).
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "usage_period" VARCHAR(7) NOT NULL DEFAULT '';
