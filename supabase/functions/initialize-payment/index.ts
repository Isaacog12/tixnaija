// @ts-nocheck
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { clientIp } from "../_shared/client-ip.ts";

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

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: getCorsHeaders(req), status: 200 });
  }
  try {
    const { email, metadata } = await req.json();
    if (!email) {
      throw new Error("Email is required");
    }
    const paystackSecret = Deno.env.get("PAYSTACK_SECRET_KEY");
    if (!paystackSecret) {
      throw new Error("Paystack secret key not configured");
    }

    // Rate Limiting Check
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseKey = (Deno.env.get("APP_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "";
    const supabase = createClient(supabaseUrl, supabaseKey);
    const userId = metadata?.userId;

    if (userId) {
      const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "").trim();
      const anonKey = (Deno.env.get("APP_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_ANON_KEY")) ?? "";
      if (!token || !anonKey) {
        return new Response(JSON.stringify({ error: "Authentication required" }), {
          status: 401,
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
        });
      }

      const authClient = createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false },
      });
      const {
        data: { user: authenticatedUser },
        error: authError,
      } = await authClient.auth.getUser(token);
      if (authError || !authenticatedUser || authenticatedUser.id !== userId) {
        return new Response(JSON.stringify({ error: "Authentication required" }), {
          status: 401,
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
        });
      }

      const { data: userProfile } = await supabase
        .from("profiles")
        .select("suspended")
        .eq("id", userId)
        .maybeSingle();
      if (userProfile?.suspended) {
        return new Response(JSON.stringify({ error: "This account is suspended and cannot make purchases." }), {
          status: 403,
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
        });
      }
    }

    // Last hop only: the first x-forwarded-for entry is caller-supplied and
    // would let anyone rotate past this rate limit.
    const ip = clientIp(req);

    const { error: rateLimitInsertError } = await supabase
      .from("rate_limit_log")
      .insert({ ip_address: ip, endpoint: "initialize_payment" });

    if (rateLimitInsertError) {
      console.error("Payment initialization rate-limit write failed:", rateLimitInsertError);
      return new Response(JSON.stringify({ error: "Could not initialize payment right now. Please try again." }), {
        status: 503,
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
      });
    }

    const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const { count, error: countError } = await supabase
      .from("rate_limit_log")
      .select("*", { count: "exact", head: true })
      .eq("ip_address", ip)
      .eq("endpoint", "initialize_payment")
      .gte("created_at", fiveMinsAgo);

    if (countError) {
      console.error("Payment initialization rate-limit read failed:", countError);
      return new Response(JSON.stringify({ error: "Could not initialize payment right now. Please try again." }), {
        status: 503,
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
      });
    } else if (count !== null && count > 10) {
      return new Response(JSON.stringify({ error: "Too many attempts, please wait a moment and try again" }), {
        status: 429,
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" }
      });
    }

    const eventId = metadata?.eventId;
    if (!eventId) {
      throw new Error("Event ID is missing from metadata");
    }

    // Fetch organizer's subaccount code
    const { data: eventData, error: eventError } = await supabase
      .from("events")
      .select("organizer_id, start_datetime, end_datetime, status, admin_cancelled")
      .eq("id", eventId)
      .single();

    if (eventError || !eventData) {
      throw new Error("Event not found");
    }

    if (eventData.status !== "published" || eventData.admin_cancelled) {
      throw new Error("This event is not available for ticket purchases.");
    }

    const start = new Date(eventData.start_datetime);
    const end = eventData.end_datetime ? new Date(eventData.end_datetime) : new Date(start.getTime() + 24 * 60 * 60 * 1000);
    if (end < new Date()) {
      throw new Error("This event has ended. Tickets are no longer available for purchase.");
    }

    const { data: profileData, error: profileError } = await supabase
      .from("profiles")
      .select("paystack_subaccount_code")
      .eq("id", eventData.organizer_id)
      .single();

    if (profileError || !profileData?.paystack_subaccount_code) {
      throw new Error("Organizer payout not configured. Cannot process payment.");
    }

    const subaccount_code = profileData.paystack_subaccount_code;

    const tickets = metadata?.tickets;
    const promoCodeId = metadata?.promoCodeId;

    if (!Array.isArray(tickets) || tickets.length === 0) {
      throw new Error("Select at least one ticket.");
    }

    let finalTotalKobo = 0;
    const requestedByType = new Map<string, number>();

    for (const item of tickets) {
      const ticketTypeId = typeof item?.ticketTypeId === "string" ? item.ticketTypeId : "";
      const quantity = Number(item?.count);

      if (!ticketTypeId || !Number.isSafeInteger(quantity) || quantity <= 0) {
        throw new Error("Invalid ticket selection. Each ticket quantity must be a positive whole number.");
      }

      requestedByType.set(ticketTypeId, (requestedByType.get(ticketTypeId) ?? 0) + quantity);
    }

    for (const [ticketTypeId, quantity] of requestedByType) {
      const { data: ticketType, error: ticketTypeError } = await supabase
        .from("ticket_types")
        .select("event_id, price_kobo, quantity_available, quantity_sold, max_per_order, sales_start_at, sales_end_at")
        .eq("id", ticketTypeId)
        .maybeSingle();

      if (ticketTypeError || !ticketType) {
        throw new Error("One of the selected ticket types could not be found.");
      }
      if (ticketType.event_id !== eventId) {
        throw new Error("A selected ticket type does not belong to this event.");
      }
      if (!Number.isSafeInteger(ticketType.price_kobo) || ticketType.price_kobo < 0) {
        throw new Error("This ticket has an invalid price. Please contact the organizer.");
      }
      if (quantity > ticketType.max_per_order) {
        throw new Error(`You can purchase at most ${ticketType.max_per_order} of this ticket per order.`);
      }
      if (ticketType.quantity_available - ticketType.quantity_sold < quantity) {
        throw new Error("There are not enough tickets available for your selection.");
      }

      const now = Date.now();
      if (ticketType.sales_start_at && new Date(ticketType.sales_start_at).getTime() > now) {
        throw new Error("Ticket sales have not started yet.");
      }
      if (ticketType.sales_end_at && new Date(ticketType.sales_end_at).getTime() <= now) {
        throw new Error("Ticket sales for this ticket type have ended.");
      }

      finalTotalKobo += ticketType.price_kobo * quantity;
      if (!Number.isSafeInteger(finalTotalKobo)) {
        throw new Error("The ticket total is invalid. Please contact the organizer.");
      }
    }

    if (finalTotalKobo <= 0) {
      throw new Error("This order is free. Please use the free ticket checkout.");
    }

    if (promoCodeId) {
      const { data: promo, error: promoError } = await supabase
        .from("promo_codes")
        .select("event_id, discount_type, discount_value, active, expires_at, max_uses, times_used")
        .eq("id", promoCodeId)
        .eq("event_id", eventId)
        .maybeSingle();

      if (promoError || !promo || !promo.active ||
          (promo.expires_at && new Date(promo.expires_at).getTime() <= Date.now()) ||
          (promo.max_uses !== null && promo.times_used >= promo.max_uses)) {
        throw new Error("This promo code is invalid, expired, or fully claimed.");
      }

      if (
        !Number.isSafeInteger(promo.discount_value) ||
        promo.discount_value <= 0 ||
        (promo.discount_type === "percent" && promo.discount_value > 100) ||
        (promo.discount_type !== "percent" && promo.discount_type !== "fixed")
      ) {
        throw new Error("This promo code has an invalid discount configuration.");
      }

      const rawDiscount = promo.discount_type === "percent"
        ? Math.floor((finalTotalKobo * promo.discount_value) / 100)
        : promo.discount_value;
      const discount = Math.max(0, Math.min(finalTotalKobo, rawDiscount));
      finalTotalKobo -= discount;
    }

    if (finalTotalKobo <= 0) {
      throw new Error("This order is free after the discount. Please use the free ticket checkout.");
    }
    if (!Number.isSafeInteger(finalTotalKobo) || finalTotalKobo > 2147483647) {
      throw new Error("This order total is too large to process. Please contact the organizer.");
    }

    const payload: any = {
      email,
      amount: finalTotalKobo,
      metadata,
      callback_url: `${allowedOrigins.includes(req.headers.get("origin") || "") ? req.headers.get("origin") : "https://tixnaija.name.ng"}/checkout/verify`,
      subaccount: subaccount_code,
      bearer: "subaccount",
    };

    const response = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${paystackSecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const data = await response.json();

    if (!data.status) {
      throw new Error(data.message || "Failed to initialize payment");
    }
    return new Response(JSON.stringify(data.data), {
      headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
    });
  } catch (error: any) {
    console.error("Initialize payment error:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
      status: 200, // Return 200 so Supabase JS client parses the JSON instead of throwing FunctionsHttpError
    });
  }
});



