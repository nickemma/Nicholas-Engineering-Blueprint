// Settings → Data & privacy → Export my data. Returns everything stored about
// the caller as one JSON file. Runs as the caller, so RLS limits every query to
// their own rows.
import { caller, cors, json } from "../_shared/auth.ts";
import { allRows } from "../_shared/pages.ts";

// Each table, and the column that keeps its rows in one order between pages.
const TABLES = { lesson_progress: "page_url", bookmarks: "page_url", notes: "page_url", activity: "id", evidence: "page_url" };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  const who = await caller(req);
  if (!who) return json({ error: "Sign in first." }, 401);
  const { client, user } = who;

  const profile = await client.from("profiles").select("*").eq("id", user.id).maybeSingle();
  if (profile.error) return json({ error: profile.error.message }, 500);
  const rows: Record<string, unknown[]> = {};
  try {
    for (const [table, order] of Object.entries(TABLES)) {
      rows[table] = await allRows((from, to) => client.from(table).select("*").eq("user_id", user.id).order(order).range(from, to));
    }
  } catch (err) {
    return json({ error: (err as Error).message }, 500);
  }

  const day = new Date().toISOString().slice(0, 10);
  return json(
    {
      exported_at: new Date().toISOString(),
      account: {
        id: user.id,
        email: user.email,
        created_at: user.created_at,
        sign_in_methods: user.identities?.map((identity) => identity.provider) ?? [],
      },
      profile: profile.data,
      ...rows,
    },
    200,
    { "Content-Disposition": `attachment; filename="blueprint-data-${day}.json"` },
  );
});
