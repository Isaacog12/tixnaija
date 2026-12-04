// @ts-ignore
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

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

/**
 * Authorize a cron job or a user with specific roles.
 *
 * IMPORTANT: The cron secret MUST be the same in TWO places:
 * 1. Edge Function environment variable: CRON_SECRET (set via `supabase secrets set CRON_SECRET=...`)
 * 2. Supabase Vault secret: tixnaija_cron_secret (set via SQL or dashboard)
 *
 * The cron job (pg_cron) reads from Vault and sends as x-cron-secret header.
 * This function checks against the Edge Function env var.
 * If they differ, cron jobs will get 401 Unauthorized.
 */
export async function authorizeCronOrRoles(
  req: Request,
  allowedRoles: string[] = [],
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const cronSecret = Deno.env.get("CRON_SECRET") ?? "";
  const suppliedSecret =
    req.headers.get("x-cron-secret") ??
    req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "").trim() ??
    "";

  // Check cron secret first (for pg_cron jobs)
  if (cronSecret && suppliedSecret && timingSafeEqual(cronSecret, suppliedSecret)) {
    return { ok: true };
  }

  // If no cron secret configured at all, give a clear error
  if (!cronSecret && allowedRoles.length === 0) {
    return { ok: false, status: 503, error: "CRON_SECRET is not configured in Edge Function environment" };
  }

  // If cron secret is configured but doesn't match, it's an auth failure
  // (don't fall through to role check for cron requests)
  if (suppliedSecret && cronSecret) {
    return { ok: false, status: 401, error: "Invalid cron secret — check that Vault tixnaija_cron_secret matches Edge Function CRON_SECRET" };
  }

  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "").trim();
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = (Deno.env.get("APP_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_ANON_KEY")) ?? "";
  const serviceRoleKey = (Deno.env.get("APP_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "";

  if (!token || !supabaseUrl || !anonKey || !serviceRoleKey) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  const authClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false },
  });
  const {
    data: { user },
    error: authError,
  } = await authClient.auth.getUser(token);

  if (authError || !user) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  const serviceClient = createClient(supabaseUrl, serviceRoleKey);
  const { data: roleRows, error: roleError } = await serviceClient
    .from("user_roles")
    .select("role")
    .eq("user_id", user.id)
    .in("role", allowedRoles);

  if (roleError || !roleRows?.length) {
    return { ok: false, status: 403, error: "Forbidden" };
  }

  const { data: profile } = await serviceClient
    .from("profiles")
    .select("suspended")
    .eq("id", user.id)
    .maybeSingle();

  if (profile?.suspended) {
    return { ok: false, status: 403, error: "Suspended accounts cannot trigger background jobs" };
  }

  return { ok: true };
}
