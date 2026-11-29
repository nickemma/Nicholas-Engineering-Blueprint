// Reads the repository's Markdown at build time and turns it into pages. Long
// guides split into one page per top-level section.
import fs from "node:fs";
import path from "node:path";
import GithubSlugger from "github-slugger";
import { toString } from "mdast-util-to-string";
import rehypeHighlight from "rehype-highlight";
import rehypeRaw from "rehype-raw";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { isPublished, resolveHref, resolveImage, urlOf, type LinkIndex } from "./links.ts";

export const ROOT = path.resolve(process.cwd(), "..");

export interface Heading {
  id: string;
  text: string;
  depth: number;
}

export interface Page {
  url: string; // with leading and trailing slashes
  file: string;
  title: string; // this page's title
  docTitle: string;
  html: string;
  headings: Heading[];
  siblings: { url: string; title: string }[]; // the sections of a split guide
  index: number;
  hasDiagram: boolean;
  nextLink?: string; // the first link under a "## Next" heading, resolved
}

interface Section {
  url: string;
  title: string;
  children: any[];
}

interface Doc {
  file: string;
  title: string;
  sections: Section[];
  definitions: any[];
  anchors: Map<string, string>;
  nextHref?: string;
}

const parser = unified().use(remarkParse).use(remarkGfm);

function walk(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const relative = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) walk(relative, found);
    else if (entry.name.endsWith(".md") && isPublished(relative)) found.push(relative);
  }
  return found;
}

function files(): string[] {
  const dirs = ["1-foundations", "2-core", "3-tracks", "math", "dsa", "system-design", "ownership"];
  return ["JOURNEY.md", ...dirs.flatMap((dir) => walk(dir))].sort();
}

function load(file: string): Doc {
  const tree: any = parser.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
  const first = tree.children.find((node: any) => node.type === "heading" && node.depth === 1);
  const title = first ? toString(first) : path.posix.basename(path.posix.dirname(file));
  const split = file.endsWith("/TEACHING.md");
  const definitions = tree.children.filter((node: any) => node.type === "definition");
  const slugger = new GithubSlugger();
  const sections: Section[] = [{ url: urlOf(file), title, children: [] }];
  const anchors = new Map<string, string>();
  let inNext = false;
  let nextHref: string | undefined;

  for (const node of tree.children) {
    if (node.type === "heading" && node.depth <= 2) inNext = node.depth === 2 && toString(node) === "Next";
    if (inNext && !nextHref) visit(node, "link", (link: any) => { nextHref ??= link.url; });
    if (node.type === "definition") continue;
    if (node === first) continue;
    let id = "";
    if (node.type === "heading") {
      id = slugger.slug(toString(node));
      node.data = { hProperties: { id } };
      if (split && node.depth === 2) {
        sections.push({ url: `${urlOf(file)}${id}/`, title: toString(node), children: [] });
      }
    }
    const section = sections.at(-1)!;
    section.children.push(node);
    if (id) anchors.set(id, section.url);
  }
  return { file, title, sections, definitions, anchors, nextHref };
}

function linkRewriter(file: string, index: LinkIndex) {
  return () => (tree: any) => {
    visit(tree, "element", (node: any) => {
      const props = node.properties ?? {};
      if (node.tagName === "a" && typeof props.href === "string") {
        props.href = resolveHref(props.href, file, index);
        if (/^https?:/.test(props.href)) props.rel = "noreferrer";
      }
      if (node.tagName === "img" && typeof props.src === "string") {
        props.src = resolveImage(props.src, file);
        props.loading = "lazy";
      }
    });
  };
}

function headingsOf(children: any[]): Heading[] {
  return children
    .filter((node) => node.type === "heading" && node.depth >= 2 && node.depth <= 3)
    .map((node) => ({ id: node.data.hProperties.id, text: toString(node), depth: node.depth }));
}

function build(): Map<string, Page> {
  const docs = new Map(files().map((file) => [file, load(file)]));
  const index: LinkIndex = {
    has: (file) => docs.has(file),
    pageOf: (file, anchor) => docs.get(file)?.anchors.get(anchor),
  };
  const pages = new Map<string, Page>();

  for (const doc of docs.values()) {
    const processor = unified()
      .use(remarkRehype, { allowDangerousHtml: true })
      .use(rehypeRaw)
      .use(linkRewriter(doc.file, index))
      .use(rehypeHighlight, { plainText: ["text", "mermaid", "tla", "markdown"], detect: false })
      .use(rehypeStringify);
    const splitGuide = doc.sections.length > 1;
    const siblings = doc.sections.map(({ url, title }) => ({ url, title }));

    doc.sections.forEach((section, i) => {
      const root: any = { type: "root", children: [...section.children, ...doc.definitions] };
      const body = processor.runSync(root);
      pages.set(section.url, {
        url: section.url,
        file: doc.file,
        title: section.title,
        docTitle: doc.title,
        html: processor.stringify(body as any),
        headings: splitGuide ? headingsOf(section.children).filter((h) => h.depth === 3) : headingsOf(section.children),
        siblings: splitGuide ? siblings : [],
        index: i,
        hasDiagram: section.children.some((node) => node.type === "code" && node.lang === "mermaid"),
        nextLink: doc.nextHref && resolveHref(doc.nextHref, doc.file, index),
      });
    });
  }
  return pages;
}

let cached: Map<string, Page> | undefined;

export function allPages(): Map<string, Page> {
  cached ??= build();
  return cached;
}

// A module in the new layout: the first numbered folder under 1-foundations/,
// 2-core/ or 3-tracks/, e.g. 2-core/02-python-runtime-and-honest-measurement/.
const MODULE = /^((?:1-foundations|2-core|3-tracks)\/(?:[^/]+\/)*?\d{2}-[^/]+\/)/;
const SHARED_UNIT = /^(3-tracks\/shared-units\/[^/]+\/)/;
const CORE_DEEP_DIVE = /^(2-core\/deep-dives\/[^/]+\/)/;

function moduleOf(file: string): string | undefined {
  return (file.match(MODULE) ?? file.match(SHARED_UNIT) ?? file.match(CORE_DEEP_DIVE))?.[0];
}

// Only published documents become lesson tabs.
export function tabsOf(file: string): { label: string; url: string }[] {
  const moduleDir = moduleOf(file);
  if (!moduleDir) return [];
  const pages = allPages();
  const tabs = [
    ["Syllabus", "README.md"],
    ["Exercises", "exercises.md"],
    ["Self-check", "self-check.md"],
    ["Gate", "gate/README.md"],
  ];
  return tabs
    .map(([label, name]) => ({ label, url: urlOf(moduleDir + name) }))
    .filter((tab) => pages.has(tab.url));
}

export function pagesUnder(prefix: string): Page[] {
  return [...allPages().values()].filter(
    (page) => page.url.startsWith(prefix) && page.url !== prefix && page.index === 0,
  );
}

// A module's lessons, in order.
export function lessonsOf(moduleUrl: string): Page[] {
  return pagesUnder(`${moduleUrl}lessons/`).sort((left, right) => left.url.localeCompare(right.url));
}

export interface Link {
  url: string;
  title: string;
}

// The module after this one: the next numbered folder beside it, or else the
// first link in the module page's "Next" section.
function nextModule(moduleDir: string): Link | undefined {
  const pages = allPages();
  const parent = path.posix.dirname(moduleDir);
  const siblings = [...pages.values()]
    .filter((page) => page.index === 0 && path.posix.dirname(path.posix.dirname(page.file)) === parent)
    .filter((page) => /^\d{2}-[^/]+\/README\.md$/.test(page.file.slice(parent.length + 1)))
    .sort((left, right) => left.url.localeCompare(right.url));
  const at = siblings.findIndex((page) => page.file === `${moduleDir}README.md`);
  const after = at >= 0 ? siblings[at + 1] : undefined;
  if (after) return { url: after.url, title: after.title };
  const href = pages.get(urlOf(`${moduleDir}README.md`))?.nextLink?.split("#")[0];
  const target = href ? pages.get(href) : undefined;
  return target && { url: target.url, title: target.title };
}

// Where a module's pages sit in reading order: the syllabus, each lesson, then
// exercises, self-check and gate, and on to the next module.
export function trailOf(page: Page): { previous?: Link; next?: Link; lesson?: { number: number; total: number } } {
  const moduleDir = moduleOf(page.file);
  if (!moduleDir || page.siblings.length > 0) return {};
  const pages = allPages();
  const moduleUrl = urlOf(`${moduleDir}README.md`);
  const lessons = lessonsOf(moduleUrl);
  const trail: Link[] = [
    moduleUrl,
    ...lessons.map((lesson) => lesson.url),
    ...["exercises.md", "self-check.md", "gate/README.md"].map((name) => urlOf(moduleDir + name)),
  ]
    .map((url) => pages.get(url))
    .filter((step): step is Page => step !== undefined)
    .map((step) => ({ url: step.url, title: step.title }));
  const at = trail.findIndex((step) => step.url === page.url);
  if (at < 0) return {};
  const lessonAt = lessons.findIndex((lesson) => lesson.url === page.url);
  return {
    previous: trail[at - 1],
    next: trail[at + 1] ?? nextModule(moduleDir),
    lesson: lessonAt >= 0 ? { number: lessonAt + 1, total: lessons.length } : undefined,
  };
}
