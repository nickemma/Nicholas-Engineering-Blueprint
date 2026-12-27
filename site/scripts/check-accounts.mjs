// Signs in to the live site's accounts service as a test learner, and saves,
// reads and removes one bookmark: what a real learner's browser does. Runs on a
// schedule in .github/workflows/accounts.yml. Exits 1 at the first step that fails.
//
// SUPABASE_URL and SUPABASE_KEY are the public values that the site itself ships.
// CHECK_EMAIL and CHECK_PASSWORD belong to an account made only for this.
const { SUPABASE_URL, SUPABASE_KEY, CHECK_EMAIL, CHECK_PASSWORD } = process.env;
for (const [name, value] of Object.entries({ SUPABASE_URL, SUPABASE_KEY, CHECK_EMAIL, CHECK_PASSWORD })) {
  if (!value) {
    console.error(`${name} isn't set`);
    process.exit(1);
  }
}

const PAGE = "/health-check/"; // not a page of the site, so it can't clash with a real bookmark
const TRIES = 3;
const PAUSE = Number(process.env.CHECK_PAUSE_MS ?? 10_000);
let token = SUPABASE_KEY;

// Tries again when the network or the server fails, but not when the answer is a clear no.
async function call(step, path, options = {}) {
  let problem;
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, PAUSE));
    try {
      const response = await fetch(`${SUPABASE_URL}${path}`, {
        ...options,
        headers: { apikey: SUPABASE_KEY, authorization: `Bearer ${token}`, "content-type": "application/json", ...options.headers },
        signal: AbortSignal.timeout(20_000),
      });
      const text = await response.text();
      if (response.ok) {
        console.log(`ok    ${step}`);
        return text ? JSON.parse(text) : undefined;
      }
      // Only the error's code: a reply's text could hold something about the account.
      let code = "";
      try {
        const body = JSON.parse(text);
        code = body.error_code ?? body.code ?? "";
      } catch {}
      problem = `status ${response.status} ${code}`.trim();
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      problem = error.name === "TimeoutError" ? "no answer in 20 s" : `no connection (${error.cause?.code ?? error.name})`;
    }
  }
  console.error(`FAIL  ${step}: ${problem}`);
  process.exit(1);
}

await call("the service is up", "/auth/v1/health");

const session = await call("sign in", "/auth/v1/token?grant_type=password", {
  method: "POST",
  body: JSON.stringify({ email: CHECK_EMAIL, password: CHECK_PASSWORD }),
});
token = session.access_token;

const title = `Health check ${new Date().toISOString()}`;
const row = `/rest/v1/bookmarks?page_url=eq.${encodeURIComponent(PAGE)}`;
await call("save a bookmark", "/rest/v1/bookmarks?on_conflict=user_id,page_url", {
  method: "POST",
  headers: { prefer: "resolution=merge-duplicates,return=minimal" },
  body: JSON.stringify({ page_url: PAGE, title }),
});
const rows = await call("read it back", `${row}&select=title`);
await call("remove it", row, { method: "DELETE" });
await call("sign out", "/auth/v1/logout?scope=local", { method: "POST" });

if (rows.length !== 1 || rows[0].title !== title) {
  console.error("FAIL  the bookmark that came back isn't the one that was saved");
  process.exit(1);
}
console.log("ok    the bookmark came back as it was saved");
