-- Migration: Monitoring alerts table and cron job for payment/email health checks.

-- Table to track alert cooldowns
CREATE TABLE IF NOT EXISTS public.monitoring_alerts (
  alert_type text PRIMARY KEY,
  last_sent_at timestamptz NOT NULL DEFAULT now(),
  details jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.monitoring_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.monitoring_alerts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.monitoring_alerts TO service_role;

-- Index for cleanup
CREATE INDEX IF NOT EXISTS idx_monitoring_alerts_last_sent ON public.monitoring_alerts (last_sent_at);

-- Cleanup old alert records (older than 30 days)
-- This can be run manually or via a separate cron job
/*
DELETE FROM public.monitoring_alerts
WHERE last_sent_at < now() - interval '30 days';
*/

-- ============================================================
-- CRON JOB: Monitor payments and emails every 5 minutes
-- ============================================================
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
DECLARE
  v_job record;
BEGIN
  FOR v_job IN
    SELECT jobid FROM cron.job WHERE jobname = 'monitor_payments_emails'
  LOOP
    PERFORM cron.unschedule(v_job.jobid);
  END LOOP;
END;
$$;

SELECT cron.schedule(
  'monitor_payments_emails',
  '*/5 * * * *',
  $job$
    SELECT net.http_post(
      url := 'https://bjijftxksykbjknbleul.supabase.co/functions/v1/monitor-payments',
      headers := jsonb_build_object('x-cron-secret', secret.decrypted_secret),
      body := '{}'::jsonb
    )
    FROM vault.decrypted_secrets AS secret
    WHERE secret.name = 'tixnaija_cron_secret';
  $job$
);

-- ============================================================
-- REQUIRED ENVIRONMENT VARIABLES (set via Supabase Dashboard or CLI):
-- ============================================================
-- ALERT_RECIPIENTS=support@tixnaija.name.ng,admin@tixnaija.name.ng
-- ALERT_UNMATCHED_PAYMENT_MINUTES=10
-- ALERT_STUCK_EMAIL_MINUTES=15
-- ALERT_COOLDOWN_MINUTES=60
-- ENVIRONMENT=production

-- To set via CLI:
-- supabase secrets set ALERT_RECIPIENTS="support@tixnaija.name.ng,admin@tixnaija.name.ng"
-- supabase secrets set ALERT_UNMATCHED_PAYMENT_MINUTES="10"
-- supabase secrets set ALERT_STUCK_EMAIL_MINUTES="15"
-- supabase secrets set ALERT_COOLDOWN_MINUTES="60"
-- supabase secrets set ENVIRONMENT="production"
-- supabase functions deploy monitor-payments --project-ref bjijftxksykbjknbleul