-- Pin search_path on SECURITY DEFINER functions that were defined without it.
--
-- A SECURITY DEFINER function without a fixed search_path resolves unqualified
-- names using the CALLER's search_path. A caller who can create objects in a
-- schema earlier in that path (commonly public) can shadow tables, operators or
-- helper functions and make the definer run their code with elevated rights.
-- Pinning search_path to public, pg_temp closes that vector; pg_catalog stays
-- implicitly first, so built-ins keep resolving normally.
--
-- Done dynamically over pg_proc so every function (including older overloads
-- left behind by CREATE OR REPLACE with changed signatures) is covered.

DO $harden$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef
      AND NOT EXISTS (
        SELECT 1
        FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS cfg
        WHERE cfg LIKE 'search_path=%'
      )
  LOOP
    BEGIN
      EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', f.signature);
      RAISE NOTICE 'Pinned search_path on %', f.signature;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'Could not pin search_path on % (not owner)', f.signature;
    END;
  END LOOP;
END;
$harden$;

-- Fail loudly if any SECURITY DEFINER function in public is still unpinned.
DO $verify$
DECLARE
  remaining text;
BEGIN
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text)
  INTO remaining
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.prosecdef
    AND NOT EXISTS (
      SELECT 1
      FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS cfg
      WHERE cfg LIKE 'search_path=%'
    );

  IF remaining IS NOT NULL THEN
    RAISE EXCEPTION 'SECURITY DEFINER functions still missing search_path: %', remaining;
  END IF;
END;
$verify$;
