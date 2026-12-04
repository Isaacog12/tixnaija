-- Migration: Schedule the payment reconciliation worker.
--
-- This job runs every 5 minutes to find successful Paystack payments
-- that were recorded in payment_events but failed to create orders
-- (typically because the webhook's fallback verification failed).
-- It uses the same Vault secret as other cron jobs.

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
DECLARE
  v_job record;
BEGIN
  FOR v_job IN
    SELECT jobid FROM cron.job WHERE jobname = 'reconcile_payments'
  LOOP
    PERFORM cron.unschedule(v_job.jobid);
  END LOOP;
END;
$$;

SELECT cron.schedule(
  'reconcile_payments',
  '*/5 * * * *',
  $job$
    SELECT net.http_post(
      url := 'https://bjijftxksykbjknbleul.supabase.co/functions/v1/reconcile-payments',
      headers := jsonb_build_object('x-cron-secret', secret.decrypted_secret),
      body := '{}'::jsonb
    )
    FROM vault.decrypted_secrets AS secret
    WHERE secret.name = 'tixnaija_cron_secret';
  $job$
);