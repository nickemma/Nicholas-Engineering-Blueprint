// Checks what search engines get from the built site, in dist/: each public page
// has a title and a description of its own, names its own address, and is in the
// sitemap. A learner's own pages aren't.
import fs from "node:fs";
import path from "node:path";
import { canonicalOf } from "./sitemap.mjs";

const DIST = "dist";
const SITE = "https://www.systemsblueprint.tech";
const problems = [];
const seen = { title: new Map(), description: new Map() };
const listed = new Set([...fs.readFileSync(`${DIST}/sitemap.xml`, "utf8").matchAll(/<loc>([^<]+)</g)].map((match) => match[1]));
let pages = 0;

for (const file of fs.readdirSync(DIST, { recursive: true }).filter((name) => name.endsWith(".html"))) {
  const html = fs.readFileSync(path.join(DIST, file), "utf8");
  const page = `/${file.replace(/index\.html$/, "")}`;
  const canonical = canonicalOf(html);
  if (!canonical) {
    if (!/content="noindex"/.test(html)) problems.push(`${page}: neither an address nor "noindex"`);
    continue;
  }
  pages += 1;
  if (canonical !== SITE + page) problems.push(`${page}: names ${canonical}`);
  if (!listed.delete(canonical)) problems.push(`${page}: not in the sitemap`);
  if (!html.includes('property="og:image"')) problems.push(`${page}: no preview picture`);
  for (const [, json] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(json);
  const found = { title: html.match(/<title>([^<]*)</)?.[1], description: html.match(/<meta name="description" content="([^"]*)"/)?.[1] };
  for (const [what, text] of Object.entries(found)) {
    if (!text || text.length < (what === "title" ? 10 : 40)) problems.push(`${page}: ${what} is missing or too short: ${text}`);
    else seen[what].set(text, [...(seen[what].get(text) ?? []), page]);
  }
}
for (const address of listed) problems.push(`the sitemap has ${address}, but there's no such page`);
for (const [what, texts] of Object.entries(seen)) {
  for (const [text, where] of texts) if (where.length > 1) problems.push(`${where.length} pages share the ${what} "${text.slice(0, 80)}": ${where.slice(0, 4).join(" ")}`);
}
if (!fs.existsSync(`${DIST}/og.png`)) problems.push("og.png is missing");

for (const problem of problems) console.log(problem);
console.log(`${pages} public pages, ${problems.length} problems`);
process.exit(problems.length > 0 ? 1 : 0);
