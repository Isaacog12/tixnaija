-- Migration: Health check cron job status function and monitoring.

-- Function to check pg_cron job status
CREATE OR REPLACE FUNCTION public.get_cron_job_status()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, cron
AS $$
DECLARE
  v_result jsonb := '{}'::jsonb;
  v_job record;
BEGIN
  FOR v_job IN
    SELECT
      jobid,
      jobname,
      schedule,
      command,
      nodename,
      nodeport,
      database,
      username,
      active,
      jobpid,
      runid,
      start_time,
      end_time,
      return_message
    FROM cron.job_run_details
    WHERE jobname IN (
      'process_email_outbox',
      'reconcile_payments',
      'monitor_payments_emails',
      'send_event_reminders_hourly',
      'send_abandoned_reminders_hourly'
    )
    ORDER BY jobname, start_time DESC
  LOOP
    v_result := v_result || jsonb_build_object(
      v_job.jobname,
      jsonb_build_object(
        'jobid', v_job.jobid,
        'schedule', v_job.schedule,
        'active', v_job.active,
        'last_run', jsonb_build_object(
          'runid', v_job.runid,
          'start_time', v_job.start_time,
          'end_time', v_job.end_time,
          'duration_seconds', CASE
            WHEN v_job.start_time IS NOT NULL AND v_job.end_time IS NOT NULL
            THEN EXTRACT(EPOCH FROM (v_job.end_time - v_job.start_time))
            ELSE NULL END,
          'return_message', v_job.return_message
        )
      )
    );
  END LOOP;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_cron_job_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_cron_job_status() TO service_role;

-- ============================================================
-- OPTIONAL: Cron job to run health check every 5 minutes
-- (for external uptime monitoring like UptimeRobot, Better Uptime, etc.)
-- ============================================================
/*
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
DECLARE
  v_job record;
BEGIN
  FOR v_job IN
    SELECT jobid FROM cron.job WHERE jobname = 'health_check'
  LOOP
    PERFORM cron.unschedule(v_job.jobid);
  END LOOP;
END;
$$;

SELECT cron.schedule(
  'health_check',
  '*/5 * * * *',
  $job$
    SELECT net.http_post(
      url := 'https://bjijftxksykbjknbleul.supabase.co/functions/v1/health-check',
      headers := jsonb_build_object('x-cron-secret', secret.decrypted_secret),
      body := '{}'::jsonb
    )
    FROM vault.decrypted_secrets AS secret
    WHERE secret.name = 'tixnaija_cron_secret';
  $job$
);
*/

-- Note: Health check endpoint is public (no auth) so external monitors can call it.
-- If you want to protect it, add authorization similar to other functions.