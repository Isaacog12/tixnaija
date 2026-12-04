// @ts-nocheck
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { clientIp } from "../_shared/client-ip.ts";
import { getPaystackRequestedAmount } from "../_shared/paystack-amount.ts";

const allowedOrigins = [
  "https://tixnaija.vercel.app",
  "http://localhost:3000",
  "http://localhost:5173",
  "http://localhost:8080",
  "https://www.tixnaija.name.ng",
  "https://tixnaija.name.ng"
];

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://tixnaija.vercel.app",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS, PUT, DELETE",
};

function getCorsHeaders(req) {
  const origin = req?.headers?.get("origin") || "";
  const isAllowed = allowedOrigins.includes(origin);
  return {
    ...corsHeaders,
    "Access-Control-Allow-Origin": isAllowed ? origin : "https://tixnaija.vercel.app",
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** HMAC-SHA512 hex digest using the Web Crypto API (Deno-compatible). */
async function hmacSha512Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Constant-time string comparison to prevent timing attacks. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const enc = new TextEncoder();
  const bufA = enc.encode(a);
  const bufB = enc.encode(b);
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Shared checkout processing
// ---------------------------------------------------------------------------

async function processVerifiedPayment(
  reference: string,
  requestedAmount: number,
  metadata: any,
) {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseKey = (Deno.env.get("APP_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "";
  const supabase = createClient(supabaseUrl, supabaseKey);

  // Block past / cancelled events
  const { data: eventData, error: eventError } = await supabase
    .from("events")
    .select("start_datetime, end_datetime, status")
    .eq("id", metadata.eventId)
    .single();

  if (eventError || !eventData) throw new Error("Event not found");
  if (eventData.status === "cancelled") {
    throw new Error("This event has been cancelled. Tickets are no longer available.");
  }

  if (eventData.status === "completed") {
    throw new Error("This event has ended. Tickets are no longer available for purchase.");
  }

  const start = new Date(eventData.start_datetime);
  const end = eventData.end_datetime
    ? new Date(eventData.end_datetime)
    : new Date(start.getTime() + 24 * 60 * 60 * 1000);
  if (end < new Date()) {
    throw new Error("This event has ended. Tickets are no longer available for purchase.");
  }

  // Idempotency — skip if order already exists for this reference
  const { data: existingOrder } = await supabase
    .from("orders")
    .select("id, is_gift, buyer_email, recipient_email")
    .eq("payment_reference", reference)
    .maybeSingle();

  if (existingOrder) {
    // A webhook and browser verification can arrive at nearly the same time.
    // The delivery ledger makes this safe to retry without sending duplicates.
    const { error: existingEmailError } = await supabase.functions.invoke(
      "send-ticket-confirmation",
      { body: { orderId: existingOrder.id, ifUndelivered: true } },
    );
    if (existingEmailError) {
      console.error("Existing order ticket email retry failed:", existingEmailError);
    }

    return {
      order_id: existingOrder.id,
      already_existed: true,
      is_gift: Boolean(existingOrder.is_gift),
      buyer_email: existingOrder.buyer_email,
      recipient_email: existingOrder.recipient_email || existingOrder.buyer_email,
    };
  }

  // Process checkout via RPC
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
    // A simultaneous webhook/browser request may win the unique
    // payment_reference insert. Resolve that race by returning the order
    // already created for this verified transaction.
    if (checkoutError.code === "23505") {
      const { data: racedOrder, error: racedOrderError } = await supabase
        .from("orders")
        .select("id, is_gift, buyer_email, recipient_email")
        .eq("payment_reference", reference)
        .maybeSingle();

      if (!racedOrderError && racedOrder) {
        const { error: retryEmailError } = await supabase.functions.invoke(
          "send-ticket-confirmation",
          { body: { orderId: racedOrder.id, ifUndelivered: true } },
        );
        if (retryEmailError) {
          console.error("Raced order ticket email retry failed:", retryEmailError);
        }
        return {
          order_id: racedOrder.id,
          already_existed: true,
          is_gift: Boolean(racedOrder.is_gift),
          buyer_email: racedOrder.buyer_email,
          recipient_email: racedOrder.recipient_email || racedOrder.buyer_email,
        };
      }
    }

    console.error("Supabase checkout error:", checkoutError);
    throw new Error(`Database error: ${checkoutError.message}`);
  }

  // Send ticket confirmation email (fire-and-forget).
  //
  // functions.invoke() resolves with { error } for non-2xx responses instead of
  // rejecting, so a .catch() alone never fires — every failure has to be
  // inspected or it is lost silently.
  supabase.functions
    // ifUndelivered: the browser also asks for this order after checkout. The
    // delivery ledger lets whichever call arrives first send, and makes the
    // other a no-op, so the buyer gets one confirmation instead of two.
    .invoke("send-ticket-confirmation", { body: { orderId, ifUndelivered: true } })
    .then(({ error }: any) => {
      if (error) console.error("Ticket confirmation email failed:", error);
    })
    .catch((e: any) => console.error("Ticket confirmation email failed:", e));

  return {
    order_id: orderId,
    already_existed: false,
    is_gift: Boolean(metadata.isGift),
    buyer_email: metadata.buyerEmail || null,
    recipient_email: metadata.recipientEmail || metadata.buyerEmail || null,
  };
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: getCorsHeaders(req), status: 200 });
  }

  const paystackSecret = Deno.env.get("PAYSTACK_SECRET_KEY");
  if (!paystackSecret) {
    return new Response(
      JSON.stringify({ error: "Paystack secret key not configured" }),
      { headers: { ...getCorsHeaders(req), "Content-Type": "application/json" }, status: 500 },
    );
  }

  const paystackSignature = req.headers.get("x-paystack-signature");

  try {
    // -----------------------------------------------------------------------
    // MODE A — Paystack Webhook (x-paystack-signature present)
    // Paystack POSTs the full event payload directly.
    // We MUST verify the HMAC-SHA512 signature before trusting the body.
    // -----------------------------------------------------------------------
    if (paystackSignature) {
      const rawBody = await req.text();

      // Verify HMAC-SHA512 signature
      const expectedHash = await hmacSha512Hex(paystackSecret, rawBody);
      if (!timingSafeEqual(expectedHash, paystackSignature)) {
        console.error("Webhook signature mismatch — rejecting request");
        return new Response(JSON.stringify({ error: "Invalid signature" }), {
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
          status: 401,
        });
      }

      const event = JSON.parse(rawBody);

      // Only process successful charges
      if (event.event !== "charge.success") {
        return new Response(JSON.stringify({ message: "Event ignored" }), {
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
          status: 200,
        });
      }

      const txData = event.data;
      if (!txData || txData.status !== "success") {
        return new Response(JSON.stringify({ error: "Transaction not successful" }), {
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
          status: 200,
        });
      }

      if (
        txData.currency !== "NGN" ||
        typeof txData.reference !== "string" ||
        !txData.reference ||
        !Number.isSafeInteger(txData.amount) ||
        txData.amount <= 0
      ) {
        console.error("Webhook transaction currency or reference is invalid");
        return new Response(JSON.stringify({ error: "Invalid transaction details" }), {
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
          status: 400,
        });
      }

      const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
      const supabaseKey = (Deno.env.get("APP_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "";
      const supabase = createClient(supabaseUrl, supabaseKey);

      // Record charge event into payment_events
      try {
        await supabase.from("payment_events").upsert(
          {
            reference: txData.reference,
            event_type: event.event,
            amount_kobo: txData.amount,
            customer_email: txData.customer?.email || null,
            channel: txData.channel || null,
            status: txData.status,
            metadata: txData.metadata || null,
            raw_payload: event,
          },
          { onConflict: "reference,event_type" }
        );
      } catch (logErr) {
        console.error("Failed to persist payment_event:", logErr);
      }

      const metadata = txData.metadata;
      if (!metadata || !metadata.eventId || !metadata.tickets) {
        return new Response(
          JSON.stringify({ error: "Missing order metadata in webhook payload" }),
          { headers: { ...getCorsHeaders(req), "Content-Type": "application/json" }, status: 200 },
        );
      }

      // Paystack may add its customer-paid processing fee to `amount`.
      // `requested_amount` remains the original ticket checkout amount.
      // Some webhook payload versions omit requested_amount, so retrieve the
      // canonical verified transaction rather than guessing or using the gross
      // amount in that case.
      let amountSource = txData;
      let fallbackFailed = false;
      if (!Number.isSafeInteger(txData.requested_amount)) {
        try {
          const fallbackRes = await fetch(
            `https://api.paystack.co/transaction/verify/${encodeURIComponent(txData.reference)}`,
            { headers: { Authorization: `Bearer ${paystackSecret}` } },
          );
          const fallbackData = await fallbackRes.json();
          if (
            !fallbackData.status ||
            fallbackData.data?.status !== "success" ||
            fallbackData.data?.reference !== txData.reference ||
            fallbackData.data?.currency !== "NGN" ||
            fallbackData.data?.amount !== txData.amount
          ) {
            console.error("Fallback verification failed: data mismatch", {
              reference: txData.reference,
              fallbackData,
            });
            fallbackFailed = true;
          } else {
            amountSource = fallbackData.data;
          }
        } catch (fallbackErr) {
          console.error("Fallback verification error:", fallbackErr);
          fallbackFailed = true;
        }
      }

      // If fallback failed, we still acknowledge the webhook (return 200) so Paystack
      // doesn't retry endlessly. The payment_event is already recorded with the
      // gross amount. A reconciliation job will handle order creation.
      if (fallbackFailed) {
        console.warn("Webhook acknowledged but order creation deferred — fallback verification failed", {
          reference: txData.reference,
          grossAmount: txData.amount,
        });
        return new Response(JSON.stringify({
          success: true,
          deferred: true,
          message: "Payment recorded; order creation will be retried by reconciliation job"
        }), {
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
          status: 200,
        });
      }

      const requestedAmount = getPaystackRequestedAmount(amountSource);
      const result = await processVerifiedPayment(
        txData.reference,
        requestedAmount,
        metadata,
      );

      // Link matched order ID in payment_events
      if (result && result.order_id) {
        await supabase
          .from("payment_events")
          .update({ matched_order_id: result.order_id })
          .eq("reference", txData.reference)
          .eq("event_type", event.event);
      }

      return new Response(JSON.stringify({ success: true, ...result }), {
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
        status: 200,
      });
    }

    // -----------------------------------------------------------------------
    // MODE B — Client-side verification (no signature header)
    // The browser redirects back with a reference; we call Paystack's
    // verify API to confirm the payment is genuine.
    // -----------------------------------------------------------------------
    const { reference } = await req.json();
    if (!reference) {
      throw new Error("Payment reference is required");
    }

    // Verify with Paystack API
    const verifyRes = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${paystackSecret}` },
      },
    );
    const verifyData = await verifyRes.json();

    if (!verifyData.status || verifyData.data.status !== "success") {
      throw new Error("Payment verification failed");
    }

    if (
      verifyData.data.reference !== reference ||
      verifyData.data.currency !== "NGN" ||
      !Number.isSafeInteger(verifyData.data.amount) ||
      verifyData.data.amount <= 0
    ) {
      throw new Error("Paystack returned invalid transaction details");
    }

    const metadata = verifyData.data.metadata;
    if (!metadata || !metadata.eventId || !metadata.tickets) {
      throw new Error("Missing order metadata in payment");
    }

    // -----------------------------------------------------------------------
    // Authorization for Mode B. A reference alone must not be enough to trigger
    // fulfilment, because this path runs with the service role:
    //   • Signed-in orders (metadata.userId) require a valid Supabase JWT that
    //     belongs to exactly that user.
    //   • Guest orders have no session to prove (guest checkout is anonymous), so
    //     they are accepted only once Paystack has confirmed the charge above,
    //     and are throttled per IP to make reference guessing impractical.
    // -----------------------------------------------------------------------
    const modeBSupabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";

    if (metadata.userId) {
      const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
      const anonKey = (Deno.env.get("APP_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_ANON_KEY")) ?? "";

      if (!token || !anonKey) {
        return new Response(JSON.stringify({ error: "Authentication required" }), {
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
          status: 401,
        });
      }

      const authClient = createClient(modeBSupabaseUrl, anonKey, {
        auth: { persistSession: false },
      });
      const {
        data: { user },
        error: authError,
      } = await authClient.auth.getUser(token);

      if (authError || !user || user.id !== metadata.userId) {
        console.error("Verify payment rejected: caller does not own this order", {
          reference,
          expected: metadata.userId,
          actual: user?.id ?? null,
        });
        return new Response(
          JSON.stringify({ error: "You are not authorized to verify this payment" }),
          {
            headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
            status: 403,
          },
        );
      }
    } else {
      // Last hop only: the first x-forwarded-for entry is caller-supplied.
      const ipAddress = clientIp(req);
      const limitClient = createClient(
        modeBSupabaseUrl,
        (Deno.env.get("APP_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "",
      );

      // Fail closed: if the counter cannot be written, do not serve the request.
      const { error: logError } = await limitClient
        .from("rate_limit_log")
        .insert({ ip_address: ipAddress, endpoint: "verify_payment_guest" });

      if (logError) {
        console.error("Guest verify rate-limit write failed:", logError);
        return new Response(
          JSON.stringify({ error: "Could not verify this payment right now. Please try again." }),
          {
            headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
            status: 503,
          },
        );
      }

      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const { count, error: countError } = await limitClient
        .from("rate_limit_log")
        .select("*", { count: "exact", head: true })
        .eq("ip_address", ipAddress)
        .eq("endpoint", "verify_payment_guest")
        .gte("created_at", tenMinutesAgo);

      if (countError) {
        console.error("Guest verify rate-limit read failed:", countError);
        return new Response(
          JSON.stringify({ error: "Could not verify this payment right now. Please try again." }),
          {
            headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
            status: 503,
          },
        );
      }

      if (typeof count === "number" && count > 20) {
        return new Response(
          JSON.stringify({ error: "Too many verification attempts. Please try again later." }),
          {
            headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
            status: 429,
          },
        );
      }
    }

    // Validate the fee-inclusive amount and reconcile using Paystack's
    // original requested amount, not the customer's gross charge.
    const requestedAmount = getPaystackRequestedAmount(verifyData.data);
    const result = await processVerifiedPayment(
      reference,
      requestedAmount,
      metadata,
    );

    return new Response(JSON.stringify({ success: true, ...result }), {
      headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
    });
  } catch (error: any) {
    console.error("Verify payment error:", error);
    return new Response(
      JSON.stringify({ error: error.message || "Unknown error" }),
      {
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
        // Paystack retries webhook deliveries only when it receives a
        // non-2xx response. Never acknowledge a webhook we failed to process.
        status: paystackSignature ? 500 : 200,
      },
    );
  }
});



