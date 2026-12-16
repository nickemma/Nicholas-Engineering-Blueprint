// Shared by the Edge Functions: CORS for the static site, and the caller's
// identity from their access token. The site sends the token as a bearer
// header (no cookies), so a wildcard origin doesn't widen access.
import { createClient, type SupabaseClient, type User } from "npm:@supabase/supabase-js@2";

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...cors, "Content-Type": "application/json", ...headers },
  });
}

// A client that acts as the caller, so Row Level Security applies to every
// query, and the caller's user record. Null when the token is missing or bad.
export async function caller(req: Request): Promise<{ client: SupabaseClient; user: User } | null> {
  const header = req.headers.get("Authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const client = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: header } },
    auth: { persistSession: false },
  });
  const { data, error } = await client.auth.getUser(header.slice("Bearer ".length));
  if (error || !data.user) return null;
  return { client, user: data.user };
}
