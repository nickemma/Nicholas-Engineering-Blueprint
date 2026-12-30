// What search engines and link previews get to know about a page.
export const SITE_URL = "https://www.systemsblueprint.tech";

// A learner's own pages and the sign-in pages: nothing to find there. They stay
// open in robots.txt, because a crawler has to read "noindex" to follow it.
const PRIVATE = /^\/(404|auth|dashboard|progress|reset-password|settings|sign-in|sign-up|welcome)(\/|\.html$|$)/;
export const isPrivate = (path: string) => PRIVATE.test(path);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
      hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(+dec) : (ENTITIES[name] ?? all))
    .replace(/\s+/g, " ")
    .trim();
}

// Shortens at the end of a sentence if that leaves enough, else between words.
export function shorten(text: string, most = 160): string {
  if (text.length <= most) return text;
  const cut = text.slice(0, most);
  const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  if (sentence >= 70) return cut.slice(0, sentence + 1);
  return `${cut.slice(0, cut.lastIndexOf(" ", most - 2)).replace(/[\s,;:.(–-]+$/, "")}…`;
}

// A page's description is its own opening: the first paragraphs, until there's
// enough to say what the page is about.
export function summary(html: string): string | undefined {
  let text = "";
  for (const [, inner] of html.matchAll(/<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/g)) {
    const paragraph = plain(inner);
    if (!/[.?!:]$/.test(paragraph)) continue; // a badge or a caption
    text = `${text} ${paragraph.replace(/:$/, ".")}`.trim();
    if (text.length >= 70) return shorten(text);
  }
  return text.length >= 40 ? text : undefined;
}

export interface Crumb {
  label: string;
  url?: string;
}

export function breadcrumbs(crumbs: Crumb[], title: string, path: string) {
  const steps = [...crumbs.filter((crumb) => crumb.url), { label: title, url: path }];
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: steps.map((step, i) => ({ "@type": "ListItem", position: i + 1, name: step.label, item: SITE_URL + step.url })),
  };
}
