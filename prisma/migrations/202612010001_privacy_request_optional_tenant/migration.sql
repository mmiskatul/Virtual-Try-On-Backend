-- A privacy request no longer needs a brand: shoppers who belong to no shop were being filed under an unrelated one.
-- Deleting a brand now clears the link instead of deleting the request, so the compliance record is kept.
-- Changes only "data_governance_requests", deletes no rows, and is safe to run more than once.
BEGIN;

ALTER TABLE "data_governance_requests" ALTER COLUMN "tenant_id" DROP NOT NULL;

ALTER TABLE "data_governance_requests" DROP CONSTRAINT IF EXISTS "data_governance_requests_tenant_id_fkey";

ALTER TABLE "data_governance_requests"
  ADD CONSTRAINT "data_governance_requests_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
