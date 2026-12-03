// @ts-nocheck
// supabase/functions/_shared/unsubscribe.ts
//
// Cryptographically signed token utility for one-click, session-less unsubscriptions.
//
// Prefer a dedicated signing secret. The application secret/service-role key is a
// backward-compatible fallback for projects where the dedicated secret was never
// configured. Both the sender and unsubscribe verifier use this same helper.

function getUnsubscribeSigningSecret(): string {
  const secret =
    Deno.env.get("UNSUBSCRIBE_HMAC_SECRET") ??
    Deno.env.get("APP_SECRET_KEY") ??
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!secret) {
    throw new Error("Unsubscribe signing secret is not configured.");
  }

  if (!Deno.env.get("UNSUBSCRIBE_HMAC_SECRET")) {
    console.warn(
      "UNSUBSCRIBE_HMAC_SECRET is not configured; using the application secret fallback. Configure a dedicated secret for stronger key separation.",
    );
  }

  return secret;
}

export async function generateUnsubscribeToken(
  email: string,
  category: string = "marketing_emails"
): Promise<string> {
  const secret = getUnsubscribeSigningSecret();
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const data = `${email.trim().toLowerCase()}:${category}`;
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyUnsubscribeToken(
  email: string,
  category: string,
  token: string
): Promise<boolean> {
  try {
    const expected = await generateUnsubscribeToken(email, category);
    return expected === token;
  } catch (err) {
    console.error("Token verification error:", err);
    return false;
  }
}
