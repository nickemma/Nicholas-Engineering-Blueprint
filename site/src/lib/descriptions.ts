import { allPages, type Page } from "./content.ts";
import { shorten, summary } from "./seo.ts";

// Exercises, gates and self-checks open with the same words in every module.
// Such a page also says which one it is.
let openings: Map<string, number> | undefined;

export function describe(page: Page, name: string): string | undefined {
  if (!openings) {
    openings = new Map();
    for (const { html } of allPages().values()) {
      const text = summary(html);
      if (text) openings.set(text, (openings.get(text) ?? 0) + 1);
    }
  }
  const text = summary(page.html);
  if (!text) return undefined;
  return openings.get(text)! > 1 ? shorten(`${name}: ${text}`) : text;
}
