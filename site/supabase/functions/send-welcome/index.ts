import { timingSafeEqual } from "node:crypto";
import { createClient } from "npm:@supabase/supabase-js@2";
import { json } from "../_shared/auth.ts";

const encoder = new TextEncoder();
const sendTimeoutMs = 8_000;
const idempotencyWindowMs = 24 * 60 * 60 * 1_000;

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  const webhookSecret = Deno.env.get("WELCOME_WEBHOOK_SECRET");
  if (!webhookSecret) return json({ error: "Welcome email is not configured." }, 503);

  const expected = encoder.encode(webhookSecret);
  const supplied = encoder.encode(req.headers.get("x-welcome-webhook-secret") ?? "");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return json({ error: "Unauthorized." }, 401);
  }

  const { type, table, schema, record } = await req.json().catch(() => ({})) ?? {};
  const id = record?.user_id;
  if (type !== "INSERT" || schema !== "public" || table !== "welcome_emails" ||
      typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) {
    return json({ error: "Expected a welcome email insert." }, 400);
  }

  const apiKey = Deno.env.get("RESEND_API_KEY");
  const template = Deno.env.get("RESEND_WELCOME_TEMPLATE_ID");
  if (!apiKey || !template) return json({ error: "Welcome email is not configured." }, 503);

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const fields = "recipient, first_attempt_at, sent_at";
  const attempt = await db.from("welcome_emails")
    .update({ first_attempt_at: new Date().toISOString() })
    .eq("user_id", id).is("first_attempt_at", null).is("sent_at", null).select(fields).maybeSingle();
  if (attempt.error) return json({ error: "Could not record the delivery attempt." }, 500);

  const message = attempt.data ? attempt : await db.from("welcome_emails").select(fields).eq("user_id", id).maybeSingle();
  if (message.error) return json({ error: "Could not read the welcome email." }, 500);
  if (!message.data || message.data.sent_at) return json({ sent: false });
  const firstAttempt = Date.parse(message.data.first_attempt_at);
  // Resend's key deduplicates concurrent delivery and retries for 24 hours.
  // Stop before it expires if delivery succeeded but PostgreSQL did not record it.
  if (!Number.isFinite(firstAttempt) || Date.now() + sendTimeoutMs >= firstAttempt + idempotencyWindowMs) {
    return json({ error: "The retry window has elapsed. Check Resend for delivery before retrying." }, 409);
  }

  try {
    const result = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `systems-blueprint-welcome/${id}`,
      },
      body: JSON.stringify({
        from: "Systems Blueprint <no-reply@mail.systemsblueprint.tech>",
        to: [message.data.recipient],
        subject: "Welcome to Systems Blueprint",
        template: { id: template },
      }),
      signal: AbortSignal.timeout(sendTimeoutMs),
    });
    if (!result.ok) return json({ error: "Resend rejected the welcome email.", status: result.status }, 502);
  } catch {
    return json({ error: "Could not reach Resend." }, 502);
  }

  const { error } = await db.from("welcome_emails").update({ sent_at: new Date().toISOString() }).eq("user_id", id).is("sent_at", null);
  if (error) return json({ error: "Resend accepted the email, but delivery could not be recorded." }, 500);
  return json({ sent: true });
});
