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

function getCorsHeaders(req: any) {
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
    const paystackSecret = Deno.env.get("PAYSTACK_SECRET_KEY");
    if (!paystackSecret) {
      throw new Error("Paystack secret key not configured");
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = (Deno.env.get("APP_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "";
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);
    
    // Rate limit by the gateway-appended client IP and fail closed if
    // the limiter cannot reliably enforce the cap.
    const ip = clientIp(req);
    const { error: rateLimitInsertError } = await supabaseAdmin
      .from("rate_limit_log")
      .insert({ ip_address: ip, endpoint: "connect_payout_account" });

    if (rateLimitInsertError) {
      console.error("Payout rate-limit write failed:", rateLimitInsertError);
      return new Response(JSON.stringify({ error: "Could not process this request right now. Please try again." }), {
        status: 503,
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
      });
    }

    const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const { count, error: countError } = await supabaseAdmin
      .from("rate_limit_log")
      .select("*", { count: "exact", head: true })
      .eq("ip_address", ip)
      .eq("endpoint", "connect_payout_account")
      .gte("created_at", fiveMinsAgo);

    if (countError) {
      console.error("Payout rate-limit read failed:", countError);
      return new Response(JSON.stringify({ error: "Could not process this request right now. Please try again." }), {
        status: 503,
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
      });
    }

    if (count !== null && count > 20) {
      return new Response(JSON.stringify({ error: "Too many attempts, please wait a moment and try again" }), {
        status: 429,
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
      });
    }

    if (req.method === "GET") {
      // Fetch banks from Paystack
      const response = await fetch("https://api.paystack.co/bank?country=nigeria", {
        headers: { Authorization: `Bearer ${paystackSecret}` },
      });
      const data = await response.json();
      if (!data.status) throw new Error(data.message || "Failed to fetch banks");
      
      return new Response(JSON.stringify(data.data), {
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
      });
    }

    if (req.method === "POST") {
      // Authenticate caller first before any resolution or modification
      const authHeader = req.headers.get("Authorization");
      if (!authHeader) {
        return new Response(JSON.stringify({ error: "Missing Authorization header" }), {
          status: 401,
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
        });
      }

      const anonKey = (Deno.env.get("APP_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_ANON_KEY")) ?? "";
      const supabaseAuth = createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false },
        global: { headers: { Authorization: authHeader } },
      });

      const jwt = authHeader.replace('Bearer ', '');
      const { data: userData, error: userError } = await supabaseAuth.auth.getUser(jwt);
      if (userError || !userData?.user) {
        return new Response(JSON.stringify({ error: `Unauthorized: ${userError?.message || "No user found"}` }), {
          status: 401,
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
        });
      }

      const userId = userData.user.id;
      const body = await req.json();

      if (body.action === "resolve") {
        const { bank_code, account_number } = body;
        if (!bank_code || !account_number) throw new Error("Missing bank details for resolution");
        
        const response = await fetch(`https://api.paystack.co/bank/resolve?account_number=${account_number}&bank_code=${bank_code}`, {
          headers: { Authorization: `Bearer ${paystackSecret}` },
        });
        const data = await response.json();
        if (!data.status) throw new Error(data.message || "Failed to resolve account");
        
        return new Response(JSON.stringify(data.data), {
          headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
        });
      }

      // Setup Subaccount
      const { bank_code, account_number } = body;
      if (
        typeof bank_code !== "string" ||
        !/^[a-zA-Z0-9_-]{2,20}$/.test(bank_code) ||
        typeof account_number !== "string" ||
        !/^\d{10}$/.test(account_number)
      ) {
        throw new Error("Valid bank and account details are required");
      }

      // Resolve the account again server-side. Never trust the account name
      // supplied by the browser when creating a payout destination.
      const resolveParams = new URLSearchParams({
        account_number,
        bank_code,
      });
      const resolveResponse = await fetch(
        `https://api.paystack.co/bank/resolve?${resolveParams.toString()}`,
        { headers: { Authorization: `Bearer ${paystackSecret}` } },
      );
      const resolvedAccount = await resolveResponse.json();
      if (!resolvedAccount.status || !resolvedAccount.data?.account_name) {
        throw new Error(resolvedAccount.message || "Could not verify this bank account");
      }
      const verifiedAccountName = String(resolvedAccount.data.account_name).trim();

      // Create Paystack Subaccount
      const response = await fetch("https://api.paystack.co/subaccount", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${paystackSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          business_name: verifiedAccountName,
          settlement_bank: bank_code,
          account_number,
          percentage_charge: parseFloat(Deno.env.get("PLATFORM_FEE_PERCENTAGE") ?? "10"),
        }),
      });

      const data = await response.json();
      if (!data.status) {
        throw new Error(data.message || "Failed to create subaccount");
      }

      if (
        typeof data.data.subaccount_code !== "string" ||
        !data.data.account_name ||
        !data.data.account_number ||
        !data.data.settlement_bank
      ) {
        throw new Error("Paystack returned incomplete payout account details");
      }
      const subaccount_code = data.data.subaccount_code;

      // Persist only the account details returned by Paystack after its
      // server-side account resolution and successful subaccount creation.
      const { error: profileError } = await supabaseAdmin
        .from("profiles")
        .update({
          paystack_subaccount_code: subaccount_code,
          subaccount_created_at: new Date().toISOString(),
          bank_name: String(data.data.settlement_bank).trim(),
          bank_account_number: String(data.data.account_number),
          bank_account_name: String(data.data.account_name).trim(),
        })
        .eq("id", userId);

      if (profileError) {
        throw new Error(`Failed to save subaccount: ${profileError.message}`);
      }

      return new Response(JSON.stringify({ success: true, subaccount_code }), {
        headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
      });
    }

    throw new Error("Method not allowed");
  } catch (error: any) {
    console.error("Connect payout account error:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
      status: 200,
    });
  }
});
