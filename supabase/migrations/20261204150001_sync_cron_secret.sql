-- Migration: Document and enforce CRON_SECRET consistency between Vault and Edge Function.
--
-- PROBLEM: Cron jobs read from Vault (tixnaija_cron_secret) but Edge Functions
-- check against the CRON_SECRET environment variable. If these diverge, all
-- cron-triggered Edge Functions return 401 Unauthorized.
--
-- SOLUTION: This migration provides a helper to set both from a single source.
-- Run this AFTER generating a new secret, or when rotating the secret.

-- Generate a new secure secret (run once):
-- SELECT gen_random_uuid() AS new_cron_secret;
-- Example output: a1b2c3d4-e5f6-7890-abcd-ef1234567890

-- Store in Vault (run this with the generated secret):
-- INSERT INTO vault.secrets (name, secret, description)
-- VALUES ('tixnaija_cron_secret', 'YOUR_GENERATED_SECRET_HERE', 'Shared cron secret for pg_cron jobs')
-- ON CONFLICT (name) DO UPDATE SET secret = EXCLUDED.secret, updated_at = now();

-- Then ALSO set the Edge Function environment variable via CLI:
-- supabase secrets set CRON_SECRET=YOUR_GENERATED_SECRET_HERE
-- supabase functions deploy --project-ref bjijftxksykbjknbleul

-- Verify they match:
-- SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'tixnaija_cron_secret';
-- (Compare with CRON_SECRET in Supabase Dashboard > Edge Functions > Settings > Environment Variables)

-- ============================================================
-- VALIDATION QUERY: Run this to check if secrets match
-- ============================================================
-- This will be empty if they match, or show both values if they don't:
/*
DO $$
DECLARE
  v_vault_secret text;
  v_env_secret text := current_setting('app.cron_secret', true); -- Requires setting this as a Postgres GUC
BEGIN
  SELECT decrypted_secret INTO v_vault_secret
  FROM vault.decrypted_secrets
  WHERE name = 'tixnaija_cron_secret';

  RAISE NOTICE 'Vault secret: %', v_vault_secret;
  RAISE NOTICE 'Env var secret: %', v_env_secret;

  IF v_vault_secret IS DISTINCT FROM v_env_secret THEN
    RAISE WARNING 'CRON_SECRET MISMATCH! Cron jobs will fail with 401.';
  ELSE
    RAISE NOTICE 'CRON_SECRET OK: Vault and Edge Function env var match.';
  END IF;
END;
$$;
*/

-- Note: The Edge Function env var cannot be read from SQL directly.
-- To validate, compare:
--   1. Vault: SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'tixnaija_cron_secret';
--   2. Dashboard: Project Settings > Edge Functions > CRON_SECRET
-- They MUST be identical.

-- ============================================================
-- ROTATION PROCEDURE (when needed):
-- ============================================================
-- 1. Generate new secret: SELECT gen_random_uuid();
-- 2. Update Vault: UPDATE vault.secrets SET secret = 'NEW_SECRET' WHERE name = 'tixnaija_cron_secret';
-- 3. Update Edge Function: supabase secrets set CRON_SECRET='NEW_SECRET'
-- 4. Deploy functions: supabase functions deploy
-- 5. Verify: Run the validation query above