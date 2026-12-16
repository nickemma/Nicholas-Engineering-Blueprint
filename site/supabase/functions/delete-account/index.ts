// Settings → Data & privacy → Delete account. Removes the caller's profile
// pictures, then the auth user; every table row goes with it (on delete
// cascade). Deleting a user needs the service role, which only this function
// holds; the site never sees it.
import { createClient } from "npm:@supabase/supabase-js@2";
import { caller, cors, json } from "../_shared/auth.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  const who = await caller(req);
  if (!who) return json({ error: "Sign in first." }, 401);

  // The site asks the learner to type DELETE; check it here too so a stray
  // request can't remove an account.
  const body = await req.json().catch(() => ({}));
  if (body?.confirm !== "DELETE") return json({ error: 'Send {"confirm": "DELETE"} to delete the account.' }, 400);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const id = who.user.id;

  const listed = await admin.storage.from("avatars").list(id);
  if (listed.error) return json({ error: listed.error.message }, 500);
  if (listed.data.length > 0) {
    const removed = await admin.storage.from("avatars").remove(listed.data.map((file) => `${id}/${file.name}`));
    if (removed.error) return json({ error: removed.error.message }, 500);
  }

  const deleted = await admin.auth.admin.deleteUser(id);
  if (deleted.error) return json({ error: deleted.error.message }, 500);
  return json({ deleted: true });
});
