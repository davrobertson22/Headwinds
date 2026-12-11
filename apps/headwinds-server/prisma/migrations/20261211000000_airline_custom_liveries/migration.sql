-- Player-uploaded liveries (2026-12-11): a JSON map { templateId: dataURL }
-- (engine data/customLivery.js) as its own Airline column, with the same
-- treatment as customLogo / customTail (lib/logoColumn.mjs): written only by
-- SET_CUSTOM_LIVERY, never re-TOASTed by the tick, served to rivals as
-- /liveries/<id>/<templateId>?v=<hash> URLs rather than the bytes.
--
-- Additive and nullable: no table rewrite, no backfill. Run
-- `npx prisma migrate deploy` after deploying — the server selects the column
-- on every airline read.
ALTER TABLE "Airline" ADD COLUMN "customLiveries" TEXT;

-- rival_state_of() is the SQL twin of projectRivalState() (humanRivals.mjs
-- RIVAL_DROPPED_KEYS); the two subtract the same keys, so the liveries join
-- the logo and tail. Only the subtraction line changes from the latest
-- definition (20261108010000_rival_state_wifi). The blob never carries the
-- key, so no rivalState backfill is needed.
CREATE OR REPLACE FUNCTION public.rival_state_of(s jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $fn$
  SELECT (s - 'financialHistory' - 'statsHistory' - 'fleet' - 'lastReport' - 'customLogo' - 'customTail' - 'customLiveries')
    || jsonb_build_object(
         'financialHistory',
           CASE WHEN jsonb_typeof(s->'financialHistory') = 'array'
                THEN (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                               'profit', e->'profit', 'revenue', e->'revenue',
                               'passengers', e->'passengers',
                               'fuelIndex', e->'fuelIndex', 'fuelMultiplier', e->'fuelMultiplier',
                               'depreciation', e->'depreciation', 'loanPayments', e->'loanPayments',
                               'loanInterest', e->'loanInterest', 'leaseDepositReturned', e->'leaseDepositReturned') ORDER BY ord), '[]'::jsonb)
                        FROM jsonb_array_elements(jsonb_path_query_array(s, '$.financialHistory[last-12 to last]'::jsonpath))
                             WITH ORDINALITY AS fh(e, ord))
                ELSE '[]'::jsonb END,
         'statsHistory',
           CASE WHEN jsonb_typeof(s->'statsHistory') = 'array'
                THEN (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                               'sharePrice', e->'sharePrice') ORDER BY ord), '[]'::jsonb)
                        FROM jsonb_array_elements(jsonb_path_query_array(s, '$.statsHistory[last-25 to last]'::jsonpath))
                             WITH ORDINALITY AS sh(e, ord))
                ELSE '[]'::jsonb END,
         'fleet',
           CASE WHEN jsonb_typeof(s->'fleet') = 'array'
                THEN (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                               'id', e->'id', 'typeId', e->'typeId', 'config', e->'config',
                               'ageWeeks', e->'ageWeeks', 'status', e->'status',
                               'hasWifi', e->'hasWifi') ORDER BY ord), '[]'::jsonb)
                        FROM jsonb_array_elements(s->'fleet') WITH ORDINALITY AS fl(e, ord))
                ELSE '[]'::jsonb END,
         'lastReport',
           CASE WHEN jsonb_typeof(s->'lastReport') = 'object'
                THEN jsonb_build_object(
                       'reputation',      s#>'{lastReport,reputation}',
                       'reputationScore', s#>'{lastReport,reputationScore}',
                       'totalPassengers', s#>'{lastReport,totalPassengers}'
                     )
                ELSE NULL END
       )
$fn$;
