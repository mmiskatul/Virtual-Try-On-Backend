-- ONE-TIME deployment step. Not a migration: nothing runs it automatically.
--
-- Sets each shop's used count to the try-ons recorded since the start of THIS calendar month in Bangladesh
-- (running and successful ones paid from the monthly allowance; failed ones were given back).
--
-- Run it by hand:
--   * AFTER the 202612010002_extra_credits and 202612010003_usage_period migrations,
--   * while the OLD backend is stopped and BEFORE the new one starts.
--
-- It only touches shops whose month is still unknown (usage_period = ''), so running it again changes nothing.
-- If it reports 0 rows although you have shops, the new backend has already started: do not edit counts blindly.
-- It prints each changed shop with its new count. Keep the output of the preview query to compare against.
BEGIN;

UPDATE subscriptions AS s
SET try_on_used = (
      SELECT count(*)
      FROM usage_ledger AS u
      WHERE u.tenant_id = s.tenant_id
        AND u.status IN ('RESERVED', 'CONSUMED')
        AND u.credit_source = 'ALLOWANCE'
        AND u.created_at >= (extract(epoch FROM
              date_trunc('month', now() AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka') * 1000)::bigint
    ),
    usage_period = to_char(now() AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM')
WHERE s.usage_period = ''
RETURNING s.tenant_id, s.try_on_used, s.usage_period;

COMMIT;
