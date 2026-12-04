import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readRepoFile = (path: string) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("production hardening regressions", () => {
  it("keeps paid checkout behind the trusted service role", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261129082309_secure_checkout_validation_and_exact_payment.sql",
    );

    expect(sql).toContain("REVOKE ALL ON FUNCTION public.process_checkout");
    expect(sql).toContain("FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("TO service_role");
    expect(sql).toContain("p_amount_paid::numeric <> v_computed_total");
  });

  it("validates event ownership, ticket quantity, sale window, and inventory in SQL", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261129082309_secure_checkout_validation_and_exact_payment.sql",
    );

    expect(sql).toContain("v_event.status <> 'published' OR v_event.admin_cancelled");
    expect(sql).toContain("v_ticket_type.event_id <> p_event_id");
    expect(sql).toContain("v_count > v_ticket_type.max_per_order");
    expect(sql).toContain("sales_start_at");
    expect(sql).toContain("sales_end_at");
    expect(sql).toContain("FOR UPDATE OF tt");
    expect(sql).toContain("A ticket type can only appear once per order");
  });

  it("disables the legacy self-service organizer privilege grant", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261129082211_secure_organizer_policy_and_role_grant.sql",
    );

    expect(sql).toContain("REVOKE ALL ON FUNCTION public.set_organizer_status(boolean)");
    expect(sql).toContain("FROM PUBLIC, anon, authenticated, service_role");
  });

  it("requires the current organizer policy and makes acceptance immutable", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261129082211_secure_organizer_policy_and_role_grant.sql",
    );

    expect(sql).toContain("NEW.policy_version IS DISTINCT FROM '2026-11-29'");
    expect(sql).toContain("NEW.policy_accepted_at := now()");
    expect(sql).toContain("NEW.policy_accepted_at IS DISTINCT FROM OLD.policy_accepted_at");
    expect(sql).toContain("BEFORE INSERT OR UPDATE");
  });

  it("validates ticket selections before sending a Paystack request", () => {
    const source = readRepoFile(
      "supabase/functions/initialize-payment/index.ts",
    );

    expect(source).toContain("ticketType.event_id !== eventId");
    expect(source).toContain("quantity > ticketType.max_per_order");
    expect(source).toContain("quantity_available - ticketType.quantity_sold < quantity");
    expect(source).toContain("Ticket sales have not started yet");
    expect(source).toContain("Ticket sales for this ticket type have ended");
    expect(source).toContain("const response = await fetch(\"https://api.paystack.co/transaction/initialize\"");
  });

  it("prevents profile inserts from setting privileged roles or payout credentials", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261129082948_restrict_profile_insert_columns.sql",
    );

    expect(sql).toContain("REVOKE INSERT ON public.profiles FROM authenticated");
    expect(sql).toContain("GRANT INSERT (");
    expect(sql).toContain("has_column_privilege('authenticated', 'public.profiles', 'is_organizer', 'INSERT')");
    expect(sql).toContain("has_column_privilege('authenticated', 'public.profiles', 'paystack_subaccount_code', 'INSERT')");
  });

  it("prevents direct browser edits to payout destination fields", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261129082946_restrict_direct_profile_payout_updates.sql",
    );

    expect(sql).toContain("REVOKE UPDATE (bank_name, bank_account_number, bank_account_name)");
    expect(sql).toContain("has_column_privilege");
  });

  it("checks the verified Paystack reference, currency, and amount", () => {
    const source = readRepoFile(
      "supabase/functions/verify-payment/index.ts",
    );

    expect(source).toContain("verifyData.data.reference !== reference");
    expect(source).toContain('verifyData.data.currency !== "NGN"');
    expect(source).toContain("Number.isSafeInteger(verifyData.data.amount)");
    expect(source).toContain("txData.currency !== \"NGN\"");
  });

  it("restricts privileged admin RPCs and disables the legacy guest ticket lookup", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261129082648_restrict_privileged_and_legacy_rpc_access.sql",
    );

    expect(sql).toContain("REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION %s TO authenticated");
    expect(sql).toContain("public.get_guest_tickets(uuid, text)");
    expect(sql).toContain("public.check_user_notification_pref(text, text)");
  });

  it("removes direct API execution from the waitlist trigger function", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261129082849_revoke_direct_waitlist_trigger_rpc.sql",
    );

    expect(sql).toContain("REVOKE ALL ON FUNCTION public.trigger_waitlist_notification()");
    expect(sql).toContain("FROM PUBLIC, anon, authenticated, service_role");
  });

  it("does not allow wildcard Vercel origins for payment endpoints", () => {
    const initialize = readRepoFile("supabase/functions/initialize-payment/index.ts");
    const verify = readRepoFile("supabase/functions/verify-payment/index.ts");

    expect(initialize).not.toContain('origin.endsWith(".vercel.app")');
    expect(verify).not.toContain('origin.endsWith(".vercel.app")');
    expect(initialize).toContain("allowedOrigins.includes(origin)");
    expect(verify).toContain("allowedOrigins.includes(origin)");
  });

  it("only exposes organizer profiles that are both approved and public", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261129083858_restrict_public_organizer_profile_visibility.sql",
    );

    expect(sql).toContain("p.is_public IS TRUE");
    expect(sql).toContain("r.role = 'organizer'::public.app_role");
    expect(sql).not.toContain("p.organizer_slug IS NOT NULL OR");
  });
});
