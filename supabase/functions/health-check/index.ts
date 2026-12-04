// @ts-ignore
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
// @ts-ignore
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  // @ts-ignore
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  // @ts-ignore
  const supabaseKey = (Deno.env.get("APP_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "";
  const supabase = createClient(supabaseUrl, supabaseKey);

  const checks: Record<string, { status: "ok" | "warn" | "error"; message: string; details?: any }> = {};
  let overallStatus: "ok" | "warn" | "error" = "ok";

  try {
    // 1. Database connectivity
    const { error: dbError } = await supabase.from("events").select("id").limit(1);
    checks.database = {
      status: dbError ? "error" : "ok",
      message: dbError ? `Database connection failed: ${dbError.message}` : "Database connected",
    };
    if (dbError) overallStatus = "error";

    // 2. Paystack secret configured
    const paystackSecret = Deno.env.get("PAYSTACK_SECRET_KEY");
    checks.paystackConfig = {
      status: paystackSecret ? "ok" : "error",
      message: paystackSecret ? "PAYSTACK_SECRET_KEY configured" : "PAYSTACK_SECRET_KEY missing",
    };
    if (!paystackSecret) overallStatus = "error";

    // 3. ZeptoMail secret configured
    const zeptoSecret = Deno.env.get("ZEPTOMAIL_TOKEN");
    checks.zeptomailConfig = {
      status: zeptoSecret ? "ok" : "error",
      message: zeptoSecret ? "ZEPTOMAIL_TOKEN configured" : "ZEPTOMAIL_TOKEN missing",
    };
    if (!zeptoSecret) overallStatus = "error";

    // 4. Cron secret configured (both Vault and Env)
    const cronSecretEnv = Deno.env.get("CRON_SECRET");
    checks.cronSecretEnv = {
      status: cronSecretEnv ? "ok" : "warn",
      message: cronSecretEnv ? "CRON_SECRET env var configured" : "CRON_SECRET env var missing (cron jobs will fail)",
    };
    if (!cronSecretEnv) overallStatus = overallStatus === "ok" ? "warn" : overallStatus;

    // 5. Check recent payment_events health
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const { data: recentPayments, error: paymentsError } = await supabase
      .from("payment_events")
      .select("reference, status, matched_order_id, created_at")
      .eq("event_type", "charge.success")
      .eq("status", "success")
      .gte("created_at", tenMinutesAgo)
      .order("created_at", { ascending: false })
      .limit(50);

    if (paymentsError) {
      checks.recentPayments = { status: "error", message: `Could not check payments: ${paymentsError.message}` };
      overallStatus = "error";
    } else {
      const total = recentPayments?.length || 0;
      const unmatched = recentPayments?.filter(p => !p.matched_order_id).length || 0;
      checks.recentPayments = {
        status: unmatched > 0 ? "warn" : "ok",
        message: `${total} successful payment(s) in last 10 min, ${unmatched} unmatched`,
        details: { total, unmatched, thresholdMinutes: 10 },
      };
      if (unmatched > 0) overallStatus = overallStatus === "ok" ? "warn" : overallStatus;
    }

    // 6. Check email_outbox health
    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data: stuckEmails, error: emailError } = await supabase
      .from("email_outbox")
      .select("id, status, retry_count, created_at")
      .in("status", ["pending", "processing"])
      .lt("created_at", fifteenMinutesAgo)
      .limit(50);

    if (emailError) {
      checks.emailOutbox = { status: "error", message: `Could not check email outbox: ${emailError.message}` };
      overallStatus = "error";
    } else {
      const stuckCount = stuckEmails?.length || 0;
      const processingStuck = stuckEmails?.filter(e => e.status === "processing").length || 0;
      checks.emailOutbox = {
        status: stuckCount > 0 ? "warn" : "ok",
        message: `${stuckCount} stuck email(s) in outbox (older than 15 min), ${processingStuck} processing`,
        details: { stuckCount, processingStuck, thresholdMinutes: 15 },
      };
      if (stuckCount > 0) overallStatus = overallStatus === "ok" ? "warn" : overallStatus;
    }

    // 7. Check failed emails (exhausted retries)
    const { data: failedEmails, error: failedError } = await supabase
      .from("email_outbox")
      .select("id")
      .eq("status", "failed")
      .gte("retry_count", 3)
      .limit(20);

    if (failedError) {
      checks.failedEmails = { status: "error", message: `Could not check failed emails: ${failedError.message}` };
    } else {
      const failedCount = failedEmails?.length || 0;
      checks.failedEmails = {
        status: failedCount > 0 ? "warn" : "ok",
        message: `${failedCount} email(s) permanently failed after 3 retries`,
        details: { failedCount },
      };
      if (failedCount > 0) overallStatus = overallStatus === "ok" ? "warn" : overallStatus;
    }

    // 8. Check cron job status (last runs)
    const { data: cronJobs, error: cronError } = await supabase
      .rpc("get_cron_job_status");

    if (cronError) {
      checks.cronJobs = { status: "warn", message: `Could not check cron jobs: ${cronError.message}` };
    } else {
      checks.cronJobs = { status: "ok", message: "Cron jobs check available", details: cronJobs };
    }

    const statusCode = overallStatus === "ok" ? 200 : overallStatus === "warn" ? 200 : 503;

    return new Response(
      JSON.stringify({
        status: overallStatus,
        timestamp: new Date().toISOString(),
        environment: Deno.env.get("ENVIRONMENT") || "unknown",
        version: Deno.env.get("APP_VERSION") || "unknown",
        checks,
      }),
      {
        status: statusCode,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (error: any) {
    return new Response(
      JSON.stringify({
        status: "error",
        timestamp: new Date().toISOString(),
        error: error.message,
        checks,
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
});