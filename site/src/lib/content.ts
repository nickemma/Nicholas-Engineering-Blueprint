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
import { PLACEMENTS, type Placement, type SimName } from "./sims.ts";

export const ROOT = path.resolve(process.cwd(), "..");

export interface Heading {
  id: string;
  text: string;
  depth: number;
}

// The reading part of a lesson, as HTML with the simulations the site places
// in it (src/lib/sims.ts).
export type Part = { html: string } | { sim: SimName; props: Record<string, string> };

// A lesson as the site shows it: the lesson's own sections in its own order,
// all open, with simulations placed by the site and each "Build it" step
// wrapped in a card. Nothing is moved, hidden or added.
export interface LessonView {
  reading: Part[];
  // What the progress rail tracks: the lesson's own step and check headings.
  checklist: Heading[];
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
  isLesson: boolean;
  view?: LessonView;
  // A guide page with a simulation placed in it (src/lib/sims.ts): its HTML
  // split around the simulation. Lessons use `view` instead.
  parts?: Part[];
  meta?: string; // the "> Core 07 · About 7 hours · …" line, as HTML
}

export const isLessonFile = (file: string) => /\/lessons\/\d{2}-[^/]+\.md$/.test(file);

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
  const dirs = ["1-foundations", "2-core", "3-tracks", "math", "dsa", "system-design", "ownership", "review-labs", "interviews"];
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

const MARKER = /^\s*(file|edit|append|run):\s*(.+?)\s*$/;

// Reads the replay markers that sit before code blocks and labels the blocks
// for the reader: the file a block belongs to, or that a block is the output
// to expect.
function annotator() {
  return () => (tree: any) => {
    const label = (children: any[]) => {
      let pending: string[] = [];
      let carry = false;
      for (let i = 0; i < children.length; i++) {
        const node = children[i];
        if (node.type === "comment") {
          const match = String(node.value).match(MARKER);
          if (!match) continue;
          const [, kind, arg] = match;
          // file and append are followed at once by their block, edit by two
          // blocks that may have prose between them, and run by the output to
          // expect only when a plain-text block comes straight after it.
          pending =
            kind === "file" ? [arg] :
            kind === "append" ? [`Append to ${arg}`] :
            kind === "edit" ? [`${arg} · find`, `${arg} · replace with`] :
            ["Expected output"];
          carry = kind === "edit";
          continue;
        }
        if (node.type !== "element") continue;
        if (node.tagName === "pre" && pending.length > 0) {
          const isText = (node.children?.[0]?.properties?.className ?? []).includes("language-text");
          if (pending[0] !== "Expected output" || isText) node.properties = { ...node.properties, dataLabel: pending[0] };
          pending.shift();
          if (pending.length === 0) carry = false;
          continue;
        }
        if (!(carry && node.tagName === "p")) pending = [];
        if (node.children) label(node.children);
      }
    };
    label(tree.children);
  };
}

const TRACKED = new Set(["Check it", "Run it", "Break it", "Explain it"]);

function viewOf(file: string, children: any[], render: (children: any[]) => string): LessonView {
  const placements = [...(PLACEMENTS[file] ?? [])];
  const reading: Part[] = [];
  const checklist: Heading[] = [];
  let chunk: any[] = [];
  let section = "";
  let afterBuild = false;
  let card: any = null;
  const closeCard = () => {
    if (card) chunk.push(card);
    card = null;
  };
  const closeSection = () => {
    closeCard();
    for (const placement of placements.filter((p) => p.after === section)) {
      reading.push({ html: render(chunk) }, { sim: placement.sim, props: placement.props ?? {} });
      chunk = [];
      placements.splice(placements.indexOf(placement), 1);
    }
  };
  const headingOf = (node: any): Heading => ({ id: node.data.hProperties.id, text: toString(node), depth: node.depth });

  for (const node of children) {
    if (node.type === "heading" && node.depth === 2) {
      closeSection();
      section = toString(node);
      if (section === "Build it") {
        afterBuild = true;
        node.data.hProperties = { ...node.data.hProperties, dataBuild: "" };
      } else if (afterBuild && TRACKED.has(section)) {
        checklist.push(headingOf(node));
      }
      chunk.push(node);
      continue;
    }
    if (section === "Build it" && node.type === "heading" && node.depth === 3) {
      closeCard();
      checklist.push(headingOf(node));
      card = { type: "stepCard", data: { hName: "section", hProperties: { className: ["step-card"] } }, children: [node] };
      continue;
    }
    (card ? card.children : chunk).push(node);
  }
  closeSection();
  if (placements.length > 0) throw new Error(`${file}: no "## ${placements[0].after}" section for the ${placements[0].sim} simulation`);
  reading.push({ html: render(chunk) });
  return { reading, checklist };
}

// Split a guide page's HTML around the simulations placed in it. Each placed
// simulation follows the "## " section it names; `left` holds the placements
// not yet used, shared across a split guide's pages.
function partsOf(children: any[], render: (children: any[]) => string, left: Placement[]): Part[] | undefined {
  const parts: Part[] = [];
  let chunk: any[] = [];
  let section = "";
  let placed = false;
  const close = () => {
    for (const placement of left.filter((p) => p.after === section)) {
      parts.push({ html: render(chunk) }, { sim: placement.sim, props: placement.props ?? {} });
      chunk = [];
      left.splice(left.indexOf(placement), 1);
      placed = true;
    }
  };
  for (const node of children) {
    if (node.type === "heading" && node.depth === 2) {
      close();
      section = toString(node);
    }
    chunk.push(node);
  }
  close();
  if (!placed) return undefined;
  parts.push({ html: render(chunk) });
  return parts;
}

// A lesson's first line under its title says where it sits and how long it
// takes. The lesson page shows it under the title.
function metaOf(children: any[]): any | undefined {
  const first = children[0];
  if (first?.type !== "blockquote" || first.children.length !== 1) return undefined;
  const paragraph = first.children[0];
  return paragraph.type === "paragraph" && toString(paragraph).includes(" · ") ? paragraph : undefined;
}

function headingsOf(children: any[]): Heading[] {
  return children
    .filter((node) => node.type === "heading" && node.depth >= 2 && node.depth <= 3)
    .map((node) => ({ id: node.data.hProperties.id, text: toString(node), depth: node.depth }));
}

function build(): Map<string, Page> {
  const docs = new Map(files().map((file) => [file, load(file)]));
  for (const file of Object.keys(PLACEMENTS)) {
    if (!docs.has(file)) throw new Error(`src/lib/sims.ts places a simulation in ${file}, which isn't a published page`);
  }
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
      .use(annotator())
      .use(rehypeHighlight, { plainText: ["text", "mermaid", "tla", "markdown"], detect: false })
      .use(rehypeStringify);
    const splitGuide = doc.sections.length > 1;
    const siblings = doc.sections.map(({ url, title }) => ({ url, title }));

    const isLesson = isLessonFile(doc.file);
    const render = (children: any[]) => processor.stringify(processor.runSync({ type: "root", children: [...children, ...doc.definitions] } as any) as any);

    const left = isLesson ? [] : [...(PLACEMENTS[doc.file] ?? [])];
    doc.sections.forEach((section, i) => {
      const metaNode = isLesson && i === 0 ? metaOf(section.children) : undefined;
      const children = metaNode ? section.children.slice(1) : section.children;
      const html = render(children);
      const view = isLesson ? viewOf(doc.file, children, render) : undefined;
      const parts = isLesson ? undefined : partsOf(children, render, left);
      const meta = metaNode ? render(metaNode.children).trim() : undefined;
      pages.set(section.url, {
        url: section.url,
        file: doc.file,
        title: section.title,
        docTitle: doc.title,
        html,
        headings: splitGuide ? headingsOf(section.children).filter((h) => h.depth === 3) : headingsOf(section.children),
        siblings: splitGuide ? siblings : [],
        index: i,
        hasDiagram: section.children.some((node) => node.type === "code" && node.lang === "mermaid"),
        nextLink: doc.nextHref && resolveHref(doc.nextHref, doc.file, index),
        isLesson,
        view,
        parts,
        meta,
      });
    });
    if (left.length > 0) throw new Error(`${doc.file}: no "## ${left[0].after}" section for the ${left[0].sim} simulation`);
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
// A track's deep dive gets module tabs and a trail once it has lessons of its
// own, e.g. 3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda/.
const TRACK_DEEP_DIVE = /^(3-tracks\/[^/]+\/deep-dives\/[^/]+\/)/;

function trackDeepDive(file: string): string | undefined {
  const dir = file.match(TRACK_DEEP_DIVE)?.[0];
  return dir && fs.existsSync(path.join(ROOT, dir, "lessons")) ? dir : undefined;
}

export function moduleOf(file: string): string | undefined {
  return (file.match(MODULE) ?? file.match(SHARED_UNIT) ?? file.match(CORE_DEEP_DIVE))?.[0] ?? trackDeepDive(file);
}

// Only published documents become lesson tabs.
export function tabsOf(file: string): { label: string; url: string }[] {
  const moduleDir = moduleOf(file);
  if (!moduleDir) return [];
  const pages = allPages();
  const tabs = [
    ["Syllabus", "README.md"],
    ["Review lab", "review-lab.md"],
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
// the review lab, exercises, self-check and gate, and on to the next module.
export function trailOf(page: Page): { previous?: Link; next?: Link; lesson?: { number: number; total: number } } {
  const moduleDir = moduleOf(page.file);
  if (!moduleDir || page.siblings.length > 0) return {};
  const pages = allPages();
  const moduleUrl = urlOf(`${moduleDir}README.md`);
  const lessons = lessonsOf(moduleUrl);
  const trail: Link[] = [
    moduleUrl,
    ...lessons.map((lesson) => lesson.url),
    ...["review-lab.md", "exercises.md", "self-check.md", "gate/README.md"].map((name) => urlOf(moduleDir + name)),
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
    // The number in the file name, which is the one in the lesson's title. A
    // "00" lesson is the module's introduction and isn't counted.
    lesson: lessonAt >= 0
      ? {
          number: Number(page.file.match(/\/lessons\/(\d{2})-/)?.[1] ?? lessonAt + 1),
          total: lessons.filter((lesson) => !/\/lessons\/00-/.test(lesson.url)).length,
        }
      : undefined,
  };
}
