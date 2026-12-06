-- What a payment is for (plan, interval, price split) and what happened after it was paid.
-- Adds one nullable column; safe to run more than once.
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "metadata" JSONB;
