// Writes sitemap.xml after the build: every built page that names its own
// address (canonical) and isn't "noindex". Redirects and a learner's own pages
// are left out by that, so there's no second list to keep up to date.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const canonicalOf = (html) =>
  /<meta name="robots" content="noindex"/.test(html) ? undefined : html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];

export default function sitemap() {
  return {
    name: "sitemap",
    hooks: {
      "astro:build:done": ({ dir, logger }) => {
        const dist = fileURLToPath(dir);
        const addresses = fs.readdirSync(dist, { recursive: true })
          .filter((file) => file.endsWith(".html"))
          .map((file) => canonicalOf(fs.readFileSync(`${dist}/${file}`, "utf8")))
          .filter(Boolean)
          .sort();
        const rows = addresses.map((address) => `  <url><loc>${address}</loc></url>`);
        fs.writeFileSync(
          `${dist}/sitemap.xml`,
          `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join("\n")}\n</urlset>\n`,
        );
        logger.info(`${addresses.length} pages`);
      },
    },
  };
}
