// @ts-ignore
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
// @ts-ignore
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { getPaystackRequestedAmount } from "../_shared/paystack-amount.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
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

  if (!cronSecret || !suppliedSecret || cronSecret !== suppliedSecret) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const paystackSecret = Deno.env.get("PAYSTACK_SECRET_KEY");
  if (!paystackSecret) {
    return new Response(
      JSON.stringify({ error: "Paystack secret key not configured" }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 },
    );
  }

  // @ts-ignore
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  // @ts-ignore
  const supabaseKey = (Deno.env.get("APP_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "";
  const supabase = createClient(supabaseUrl, supabaseKey);

  try {
    // Find payment_events with successful charges but no matched order
    // that were created more than 5 minutes ago (give webhook time to process)
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    const { data: unmatchedPayments, error: fetchError } = await supabase
      .from("payment_events")
      .select("*")
      .eq("event_type", "charge.success")
      .eq("status", "success")
      .is("matched_order_id", null)
      .lt("created_at", fiveMinutesAgo)
      .order("created_at", { ascending: true })
      .limit(50);

    if (fetchError) {
      console.error("Failed to fetch unmatched payments:", fetchError);
      return new Response(JSON.stringify({ error: "Could not fetch payments" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!unmatchedPayments || unmatchedPayments.length === 0) {
      return new Response(JSON.stringify({ processed: 0, message: "No unmatched payments to reconcile" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let processed = 0;
    let succeeded = 0;
    let failed = 0;
    const errors: string[] = [];

    for (const payment of unmatchedPayments) {
      processed++;
      const reference = payment.reference;
      const grossAmount = payment.amount_kobo;
      const metadata = payment.metadata;

      if (!metadata || !metadata.eventId || !metadata.tickets) {
        errors.push(`${reference}: Missing metadata`);
        failed++;
        continue;
      }

      try {
        // Try to get the requested amount from Paystack
        let requestedAmount: number;

        // First check if we have requested_amount in the stored raw_payload
        const rawPayload = payment.raw_payload as any;
        if (rawPayload?.data?.requested_amount && Number.isSafeInteger(rawPayload.data.requested_amount)) {
          requestedAmount = getPaystackRequestedAmount(rawPayload.data);
        } else {
          // Call Paystack API to verify
          const verifyRes = await fetch(
            `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
            { headers: { Authorization: `Bearer ${paystackSecret}` } },
          );
          const verifyData = await verifyRes.json();

          if (
            !verifyData.status ||
            verifyData.data?.status !== "success" ||
            verifyData.data?.reference !== reference ||
            verifyData.data?.currency !== "NGN" ||
            verifyData.data?.amount !== grossAmount
          ) {
            throw new Error("Paystack verification failed or data mismatch");
          }

          requestedAmount = getPaystackRequestedAmount(verifyData.data);
        }

        // Process the checkout via the same RPC
        const { data: orderId, error: checkoutError } = await supabase.rpc(
          "process_checkout",
          {
            p_event_id: metadata.eventId,
            p_user_id: metadata.userId || null,
            p_buyer_name: metadata.buyerName,
            p_buyer_email: metadata.buyerEmail,
            p_buyer_phone: metadata.buyerPhone || null,
            p_tickets: metadata.tickets,
            p_amount_paid: requestedAmount,
            p_payment_reference: reference,
            p_promo_code_id: metadata.promoCodeId || null,
            p_is_gift: metadata.isGift || false,
            p_recipient_name: metadata.recipientName || null,
            p_recipient_email: metadata.recipientEmail || null,
            p_gift_message: metadata.giftMessage || null,
            p_promoter_link_id: metadata.promoterLinkId || null,
            p_checkout_answers: metadata.checkoutAnswers || null,
          },
        );

        if (checkoutError) {
          // Check if order was created by a concurrent webhook
          if (checkoutError.code === "23505") {
            const { data: racedOrder } = await supabase
              .from("orders")
              .select("id")
              .eq("payment_reference", reference)
              .maybeSingle();

            if (racedOrder) {
              // Link the payment event to the existing order
              await supabase
                .from("payment_events")
                .update({ matched_order_id: racedOrder.id })
                .eq("id", payment.id);
              succeeded++;
              continue;
            }
          }
          throw new Error(`Checkout failed: ${checkoutError.message}`);
        }

        // Link the payment event to the new order
        await supabase
          .from("payment_events")
          .update({ matched_order_id: orderId })
          .eq("id", payment.id);

        // Trigger ticket confirmation email
        await supabase.functions.invoke("send-ticket-confirmation", {
          body: { orderId, ifUndelivered: true },
        });

        succeeded++;
      } catch (err: any) {
        console.error(`Reconciliation failed for ${reference}:`, err);
        errors.push(`${reference}: ${err.message}`);
        failed++;
      }
    }

    return new Response(
      JSON.stringify({
        processed,
        succeeded,
        failed,
        errors: errors.length > 0 ? errors : undefined,
      }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (error: any) {
    console.error("Reconcile payments error:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});