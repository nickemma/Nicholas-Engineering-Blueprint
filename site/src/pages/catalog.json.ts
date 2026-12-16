// The curriculum outline the browser needs to work out progress (no lesson
// text). Fetched once per visit by src/app/catalog.ts.
import { clientCatalog } from "../lib/catalog.ts";

export function GET() {
  return new Response(JSON.stringify(clientCatalog()), { headers: { "Content-Type": "application/json" } });
}
