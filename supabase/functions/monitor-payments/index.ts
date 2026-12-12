// @ts-ignore
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
// @ts-ignore
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { sendEmail } from "../_shared/zeptomail.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

function timingSafeEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  if (leftBytes.length !== rightBytes.length) return false;

  let difference = 0;
  for (let index = 0; index < leftBytes.length; index++) {
    difference |= leftBytes[index] ^ rightBytes[index];
  }
  return difference === 0;
}

/** Escape untrusted text before interpolating it into the alert email HTML. */
function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface AlertConfig {
  // Alert if payment_events has unmatched successful charges older than this
  unmatchedPaymentThresholdMinutes: number;
  // Alert if email_outbox has pending items older than this
  stuckEmailThresholdMinutes: number;
  // Alert email recipients
  alertRecipients: string[];
  // Only send one alert per issue per this window
  alertCooldownMinutes: number;
}

const DEFAULT_CONFIG: AlertConfig = {
  unmatchedPaymentThresholdMinutes: 10,
  stuckEmailThresholdMinutes: 15,
  alertRecipients: [], // Will be loaded from env or config
  alertCooldownMinutes: 60,
};

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // Only allow cron job or admin to trigger
  const cronSecret = Deno.env.get("CRON_SECRET") ?? "";
  const suppliedSecret =
    req.headers.get("x-cron-secret") ??
    req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "").trim() ??
    "";

  if (!cronSecret || !suppliedSecret || !timingSafeEqual(cronSecret, suppliedSecret)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // Load config from environment
  const config: AlertConfig = {
    ...DEFAULT_CONFIG,
    unmatchedPaymentThresholdMinutes: parseInt(Deno.env.get("ALERT_UNMATCHED_PAYMENT_MINUTES") || "10", 10),
    stuckEmailThresholdMinutes: parseInt(Deno.env.get("ALERT_STUCK_EMAIL_MINUTES") || "15", 10),
    alertRecipients: (Deno.env.get("ALERT_RECIPIENTS") || "").split(",").filter(Boolean),
    alertCooldownMinutes: parseInt(Deno.env.get("ALERT_COOLDOWN_MINUTES") || "60", 10),
  };

  // @ts-ignore
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  // @ts-ignore
  const supabaseKey = (Deno.env.get("APP_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "";
  const supabase = createClient(supabaseUrl, supabaseKey);

  const alerts: Array<{ type: string; message: string; count: number; details: any[] }> = [];
  const now = new Date();

  try {
    // 1. Check for unmatched successful payments
    const paymentThreshold = new Date(now.getTime() - config.unmatchedPaymentThresholdMinutes * 60 * 1000).toISOString();

    const { data: unmatchedPayments, error: paymentError } = await supabase
      .from("payment_events")
      .select("reference, amount_kobo, customer_email, channel, created_at, raw_payload")
      .eq("event_type", "charge.success")
      .eq("status", "success")
      .is("matched_order_id", null)
      .lt("created_at", paymentThreshold)
      .order("created_at", { ascending: true })
      .limit(100);

    if (paymentError) {
      console.error("Failed to check unmatched payments:", paymentError);
    } else if (unmatchedPayments && unmatchedPayments.length > 0) {
      alerts.push({
        type: "unmatched_payment",
        message: `${unmatchedPayments.length} successful Paystack payment(s) have no matching order (older than ${config.unmatchedPaymentThresholdMinutes} min)`,
        count: unmatchedPayments.length,
        details: unmatchedPayments.map(p => ({
          reference: p.reference,
          amount: `₦${(p.amount_kobo / 100).toLocaleString()}`,
          email: p.customer_email,
          channel: p.channel,
          ageMinutes: Math.round((now.getTime() - new Date(p.created_at).getTime()) / 60000),
        })),
      });
    }

    // 2. Check for stuck email_outbox items
    const emailThreshold = new Date(now.getTime() - config.stuckEmailThresholdMinutes * 60 * 1000).toISOString();

    const { data: stuckEmails, error: emailError } = await supabase
      .from("email_outbox")
      .select("id, order_id, recipient_email, template, status, retry_count, error_message, created_at")
      .in("status", ["pending", "processing"])
      .lt("created_at", emailThreshold)
      .order("created_at", { ascending: true })
      .limit(100);

    if (emailError) {
      console.error("Failed to check stuck emails:", emailError);
    } else if (stuckEmails && stuckEmails.length > 0) {
      const processingStuck = stuckEmails.filter(e => e.status === "processing").length;
      const pendingStuck = stuckEmails.filter(e => e.status === "pending").length;

      alerts.push({
        type: "stuck_email",
        message: `${stuckEmails.length} email(s) stuck in outbox (older than ${config.stuckEmailThresholdMinutes} min): ${processingStuck} processing, ${pendingStuck} pending`,
        count: stuckEmails.length,
        details: stuckEmails.map(e => ({
          id: e.id,
          orderId: e.order_id,
          recipient: e.recipient_email,
          template: e.template,
          status: e.status,
          retries: e.retry_count,
          error: e.error_message,
          ageMinutes: Math.round((now.getTime() - new Date(e.created_at).getTime()) / 60000),
        })),
      });
    }

    // 3. Check for failed emails that exhausted retries
    const { data: failedEmails, error: failedEmailError } = await supabase
      .from("email_outbox")
      .select("id, order_id, recipient_email, template, retry_count, error_message, created_at")
      .eq("status", "failed")
      .gte("retry_count", 3)
      .order("created_at", { ascending: false })
      .limit(50);

    if (failedEmailError) {
      console.error("Failed to check failed emails:", failedEmailError);
    } else if (failedEmails && failedEmails.length > 0) {
      alerts.push({
        type: "failed_email",
        message: `${failedEmails.length} email(s) permanently failed after 3 retries`,
        count: failedEmails.length,
        details: failedEmails.map(e => ({
          id: e.id,
          orderId: e.order_id,
          recipient: e.recipient_email,
          template: e.template,
          retries: e.retry_count,
          error: e.error_message,
        })),
      });
    }

    // 4. Check reconciliation job health (has it run recently?)
    const { data: recentReconciliation, error: reconError } = await supabase
      .from("payment_events")
      .select("matched_order_id, created_at")
      .eq("event_type", "charge.success")
      .eq("status", "success")
      .not("matched_order_id", "is", null)
      .order("created_at", { ascending: false })
      .limit(1);

    if (!reconError && recentReconciliation && recentReconciliation.length > 0) {
      const lastReconTime = new Date(recentReconciliation[0].created_at).getTime();
      const hoursSinceRecon = (now.getTime() - lastReconTime) / 3600000;
      if (hoursSinceRecon > 2) {
        alerts.push({
          type: "reconciliation_stale",
          message: `Reconciliation job hasn't matched any orders in ${hoursSinceRecon.toFixed(1)} hours`,
          count: 1,
          details: [{ lastMatchedAt: recentReconciliation[0].created_at, hoursAgo: hoursSinceRecon }],
        });
      }
    }

    // Send alerts if any
    let alertsSent = 0;
    if (alerts.length > 0 && config.alertRecipients.length > 0) {
      // Check cooldown - simple approach: track last alert time in a table
      const { data: lastAlerts } = await supabase
        .from("monitoring_alerts")
        .select("alert_type, last_sent_at")
        .in("alert_type", alerts.map(a => a.type));

      const lastAlertMap = new Map((lastAlerts || []).map(a => [a.alert_type, new Date(a.last_sent_at).getTime()]));
      const cooldownMs = config.alertCooldownMinutes * 60 * 1000;

      for (const alert of alerts) {
        const lastSent = lastAlertMap.get(alert.type) || 0;
        if (now.getTime() - lastSent < cooldownMs) {
          console.log(`Skipping alert ${alert.type} - in cooldown`);
          continue;
        }

        // Send alert email
        const htmlBody = `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 700px; margin: 0 auto; padding: 24px;">
            <h1 style="color: #dc2626; margin-bottom: 16px;">⚠️ TixNaija Monitoring Alert</h1>
            <p style="font-size: 16px; line-height: 1.6;"><strong>${escapeHtml(alert.message)}</strong></p>
            <table style="width: 100%; border-collapse: collapse; margin-top: 16px;">
              <thead>
                <tr style="background: #f3f4f6;">
                  ${alert.details[0] ? Object.keys(alert.details[0]).map(k => `<th style="padding: 8px; text-align: left; border-bottom: 2px solid #e5e7eb;">${escapeHtml(k)}</th>`).join("") : ""}
                </tr>
              </thead>
              <tbody>
                ${alert.details.slice(0, 20).map(row => `
                  <tr style="border-bottom: 1px solid #e5e7eb;">
                    ${Object.values(row).map(v => `<td style="padding: 8px;">${escapeHtml(v)}</td>`).join("")}
                  </tr>
                `).join("")}
              </tbody>
            </table>
            <p style="margin-top: 24px; color: #6b7280; font-size: 14px;">
              Alert type: ${escapeHtml(alert.type)} | Time: ${now.toISOString()} | Environment: ${escapeHtml(Deno.env.get("ENVIRONMENT") || "production")}
            </p>
          </div>
        `;

        for (const recipient of config.alertRecipients) {
          try {
            await sendEmail({
              to: { address: recipient.trim() },
              subject: `[TixNaija Alert] ${alert.type}: ${alert.count} issue(s)`,
              htmlBody,
            });
            alertsSent++;
          } catch (emailErr) {
            console.error(`Failed to send alert to ${recipient}:`, emailErr);
          }
        }

        // Record alert sent
        await supabase
          .from("monitoring_alerts")
          .upsert({
            alert_type: alert.type,
            last_sent_at: now.toISOString(),
            details: { count: alert.count, message: alert.message },
          }, { onConflict: "alert_type" });
      }
    }

    return new Response(
      JSON.stringify({
        checkedAt: now.toISOString(),
        alertsFound: alerts.length,
        alertsSent,
        alerts: alerts.map(a => ({ type: a.type, message: a.message, count: a.count })),
      }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (error: any) {
    console.error("Monitor payments error:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});