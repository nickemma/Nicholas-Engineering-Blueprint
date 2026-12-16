// Checks that the built site still shows everything its Markdown says. Every
// paragraph, heading, table cell and code block in a published .md file must
// appear, word for word, in the HTML built from it. A layout change that
// drops or rewrites lesson text fails here. Run after `astro build`.
import fs from "node:fs";
import path from "node:path";
import { toString } from "mdast-util-to-string";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { allPages, ROOT } from "../src/lib/content.ts";

const DIST = path.resolve("dist");
const parser = unified().use(remarkParse).use(remarkGfm);

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name) =>
      name[0] === "#"
        ? String.fromCodePoint(name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1)))
        : ENTITIES[name.toLowerCase()] ?? whole,
    );
}

const squash = (text) => text.replace(/\s+/g, "");

// Built text for every source file, across all the pages it was split into.
const builtText = new Map();
for (const page of allPages().values()) {
  const file = path.join(DIST, page.url, "index.html");
  if (!fs.existsSync(file)) {
    console.error(`missing page ${page.url} for ${page.file}`);
    process.exitCode = 1;
    continue;
  }
  builtText.set(page.file, (builtText.get(page.file) ?? "") + squash(textOf(fs.readFileSync(file, "utf8"))));
}

let checked = 0;
let missing = 0;
for (const [file, built] of builtText) {
  const tree = parser.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
  visit(tree, (node) => {
    let text;
    if (node.type === "code") text = node.value;
    else if (["paragraph", "heading", "tableCell"].includes(node.type)) text = toString(node, { includeImageAlt: false, includeHtml: false });
    else return;
    const want = squash(text);
    if (!want) return;
    checked += 1;
    if (!built.includes(want)) {
      missing += 1;
      if (missing <= 20) console.error(`${file}:${node.position?.start.line}: not on the page: ${text.slice(0, 100).replace(/\s+/g, " ")}`);
    }
  });
}

console.log(`${builtText.size} files, ${checked} blocks checked, ${missing} missing`);
if (missing > 0) process.exitCode = 1;
