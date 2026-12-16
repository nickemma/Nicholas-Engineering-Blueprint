// Titles of every page, for the search box in the top bar.
import { allPages } from "../lib/content.ts";

export function GET() {
  const entries = [...allPages().values()].map((page) => ({
    t: page.title,
    u: page.url,
    // Where it lives: the guide a section belongs to, or the folder path.
    s: page.index > 0 ? page.docTitle : page.url.split("/").filter(Boolean).slice(0, -1).join(" › "),
  }));
  return new Response(JSON.stringify(entries), { headers: { "Content-Type": "application/json" } });
}
