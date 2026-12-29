// What the app pages (dashboard, learning path, library, projects, progress)
// know about the curriculum, built at build time from JOURNEY.md and the
// repository's folders. The pages only arrange it; every title, sentence and
// number comes from the curriculum files, so the app can't disagree with them.
import fs from "node:fs";
import path from "node:path";
import rehypeStringify from "rehype-stringify";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { allPages, lessonsOf, ROOT, type Page } from "./content.ts";
import { parseJourney, parseTrackLines, tableAfter, type Stop } from "./journey.ts";
import { AREA_RUNS_ON, RUNS_ON, type RunsOn } from "./hardware.ts";
import { LABS } from "./labs.ts";
import { isPublished, resolveHref, urlOf } from "./links.ts";
import { PLACEMENTS } from "./sims.ts";

export type AreaId =
  | "foundations"
  | "core"
  | "shared-units"
  | "ai-infrastructure"
  | "ml-systems"
  | "data-infrastructure"
  | "storage-engines"
  | "cloud-and-network"
  | "security"
  | "deep-dives"
  | "dsa"
  | "system-design"
  | "math"
  | "ownership";

export const AREAS: { id: AreaId; label: string }[] = [
  { id: "foundations", label: "Foundations" },
  { id: "core", label: "Core" },
  { id: "shared-units", label: "Shared units" },
  { id: "ai-infrastructure", label: "AI infrastructure" },
  { id: "ml-systems", label: "ML systems" },
  { id: "data-infrastructure", label: "Data infrastructure" },
  { id: "storage-engines", label: "Storage engines" },
  { id: "cloud-and-network", label: "Cloud and network" },
  { id: "security", label: "Security" },
  { id: "deep-dives", label: "Deep dives" },
  { id: "dsa", label: "DSA" },
  { id: "system-design", label: "System design" },
  { id: "math", label: "Maths" },
  { id: "ownership", label: "Ownership" },
];

export interface CatalogLesson {
  url: string;
  title: string;
  number: number; // from the file name; 0 is a module's introduction
  time?: string; // "~6 h", from the lesson's meta line
}

export interface CatalogModule {
  id: string; // folder, e.g. 2-core/07-distributed-systems-fundamentals
  url: string;
  title: string; // "07 Distributed-systems fundamentals"
  name: string; // without the number
  number?: string; // "07"
  area: AreaId;
  stage: string; // JOURNEY.md stage, or the area label off the route
  build: string; // "You build", or the README's first paragraph
  gate?: string;
  weeks?: string;
  status?: string;
  onRoute: boolean; // in JOURNEY.md's route tables
  lessons: CatalogLesson[];
  // Pages that count towards finishing the module: its lessons, then its
  // review lab, exercises, self-check and gate; or the page itself when it has none (a DSA
  // pattern, a maths guide).
  steps: string[];
  reviewLab?: string;
  exercises?: string;
  selfCheck?: string;
  gateUrl?: string;
  labs: { title: string; url: string }[];
  runsOn: RunsOn; // from src/lib/hardware.ts
}

export interface Stage {
  id: string;
  name: string;
  blurb: string;
  modules: string[];
}

export interface SwitchyardStage {
  module: string; // module id
  number: string;
  gains: string; // HTML
  because: string;
}

export interface Capstone {
  track: string;
  title: string;
  url: string;
  benchmarked: string;
}

export interface Milestone {
  after: string;
  week: string;
  roles: string;
  because: string;
  modules: string[]; // module ids that must be complete
}

export interface InstallStep {
  before: string; // HTML
  install: string; // HTML
}

export interface Track {
  id: AreaId;
  title: string;
  url: string;
  weeks: string;
  needs: string[]; // module ids of the shared units it needs
  modules: string[];
}

export interface Catalog {
  stages: Stage[];
  modules: Record<string, CatalogModule>;
  route: string[]; // module ids in route order
  tracks: Track[];
  switchyard: SwitchyardStage[];
  capstones: Capstone[];
  milestones: Milestone[];
  install: InstallStep[];
  deepDives: string[];
  practice: { dsa: string[]; design: string[]; math: string[]; ownership: string[] };
}

const plain = (text: string) => text.replace(/\*\*|`/g, "").replace(/\[(.+?)\]\(.+?\)/g, "$1").trim();

// A table cell's Markdown as inline HTML, with links resolved like the pages'.
function inline(markdown: string, from = "JOURNEY.md"): string {
  const pages = allPages();
  const index = {
    has: (file: string) => isPublished(file) && pages.has(urlOf(file)),
    pageOf: () => undefined,
  };
  const processor = unified()
    .use(remarkParse)
    .use(remarkRehype)
    .use(() => (tree: any) => {
      visit(tree, "element", (node: any) => {
        if (node.tagName === "a") node.properties.href = resolveHref(String(node.properties.href), from, index);
      });
    })
    .use(rehypeStringify);
  return String(processor.processSync(markdown)).trim().replace(/^<p>|<\/p>$/g, "");
}

function lessonTime(page: Page): string | undefined {
  const meta = page.meta?.replace(/<[^>]+>/g, "") ?? "";
  const hours = meta.match(/About (\d+(?:[.,]\d+)?) hours?/i) ?? meta.match(/Time: ~?(\d+(?:[.,]\d+)?) ?h\b/i);
  if (hours) return `~${hours[1]} h`;
  const minutes = meta.match(/About (\d+) minutes/i) ?? meta.match(/Time: ~?(\d+) ?min/i);
  return minutes ? `~${minutes[1]} min` : undefined;
}

function firstParagraph(page: Page): string {
  const match = page.html.replace(/<blockquote>[\s\S]*?<\/blockquote>/g, "").match(/<p>([\s\S]*?)<\/p>/);
  return match ? match[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim() : "";
}

function areaOf(id: string): AreaId {
  if (id.startsWith("1-foundations")) return "foundations";
  if (/^2-core\/deep-dives|^3-tracks\/[^/]+\/deep-dives/.test(id)) return "deep-dives";
  if (id.startsWith("2-core")) return "core";
  if (id.startsWith("3-tracks/shared-units")) return "shared-units";
  for (const area of ["ai-infrastructure", "ml-systems", "data-infrastructure", "storage-engines", "cloud-and-network", "security"] as const) {
    if (id.startsWith(`3-tracks/${area}`)) return area;
  }
  if (id.startsWith("dsa")) return "dsa";
  if (id.startsWith("system-design")) return "system-design";
  if (id.startsWith("math")) return "math";
  return "ownership";
}

function moduleFrom(id: string, stop: Stop | undefined, stage: string): CatalogModule {
  const pages = allPages();
  const url = urlOf(`${id}/README.md`);
  const page = pages.get(url);
  if (!page) throw new Error(`catalog: ${id}/README.md isn't a published page`);
  const lessons = lessonsOf(url).map((lesson) => ({
    url: lesson.url,
    title: lesson.title,
    number: Number(lesson.file.match(/\/lessons\/(\d{2})-/)?.[1] ?? 0),
    time: lessonTime(lesson),
  }));
  const title = stop?.title ?? page.title;
  const numbered = title.match(/^(\d{2})\.? (.+)$/);
  const optional = (name: string) => (pages.has(urlOf(`${id}/${name}`)) ? urlOf(`${id}/${name}`) : undefined);
  const labs = [
    ...LABS.filter((lab) => lab.practice.startsWith(url)).map((lab) => ({ title: lab.title, url: lab.url })),
    ...Object.entries(PLACEMENTS)
      .filter(([file]) => file.startsWith(`${id}/`))
      .flatMap(([file, placed]) => placed.map(() => ({ title: pages.get(urlOf(file))?.title ?? file, url: urlOf(file) }))),
  ];
  const counted = lessons.filter((lesson) => lesson.number > 0 || lessons.length === 1);
  // JOURNEY.md, "What done means for a module": the gate passes, one exercise is
  // finished, you can explain it (self-check), and the review lab passes where
  // there is one. Those pages count as steps after the lessons.
  const finishing = [optional("review-lab.md"), optional("exercises.md"), optional("self-check.md"), optional("gate/README.md")].filter((u): u is string => Boolean(u));
  const runsOn = RUNS_ON[id] ?? AREA_RUNS_ON[areaOf(id)];
  if (!runsOn) throw new Error(`catalog: ${id} has no entry in src/lib/hardware.ts (what it needs to run)`);
  return {
    id,
    url,
    title,
    name: numbered ? numbered[2] : title,
    number: numbered?.[1],
    area: areaOf(id),
    stage,
    build: stop?.question ?? firstParagraph(page),
    gate: stop ? plain(stop.build.replace(/^Gate: /, "")) : undefined,
    weeks: stop?.weeks,
    status: stop?.status,
    onRoute: Boolean(stop),
    lessons,
    steps: counted.length > 0 || finishing.length > 0 ? [...counted.map((lesson) => lesson.url), ...finishing] : [url],
    reviewLab: optional("review-lab.md"),
    exercises: optional("exercises.md"),
    selfCheck: optional("self-check.md"),
    gateUrl: optional("gate/README.md"),
    labs,
    runsOn,
  };
}

const STAGE_BLURBS: Record<string, string> = {
  Foundations: "For beginners. Experienced developers take the test-out instead.",
  "The core": "For everyone. Each module builds on the one before it.",
  "Shared units": "Written once, and pulled by the tracks that need them.",
};

function numberedDirs(dir: string): string[] {
  return fs
    .readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{2}-/.test(entry.name))
    .map((entry) => `${dir}/${entry.name}`)
    .filter((id) => fs.existsSync(path.join(ROOT, id, "README.md")))
    .sort();
}

function build(): Catalog {
  const journey = fs.readFileSync(path.join(ROOT, "JOURNEY.md"), "utf8");
  const stops = parseJourney(journey);
  const modules: Record<string, CatalogModule> = {};
  const stages: Stage[] = [];
  for (const stop of stops) {
    modules[stop.id] = moduleFrom(stop.id, stop, stop.stage);
    let stage = stages.find((entry) => entry.name === stop.stage);
    if (!stage) {
      stage = { id: stop.stage.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name: stop.stage, blurb: STAGE_BLURBS[stop.stage] ?? "", modules: [] };
      stages.push(stage);
    }
    stage.modules.push(stop.id);
  }
  const route = stops.map((stop) => stop.id);

  // Off the route: deep dives with lessons, DSA patterns, design areas, maths
  // guides and ownership.
  const deepDives = ["2-core/deep-dives/a-help-desk", "2-core/deep-dives/c-for-rust-programmers", "3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda"]
    .filter((id) => fs.existsSync(path.join(ROOT, id, "README.md")));
  for (const id of deepDives) modules[id] = moduleFrom(id, undefined, "Deep dives");
  const practice = {
    dsa: numberedDirs("dsa"),
    design: fs
      .readdirSync(path.join(ROOT, "system-design"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(ROOT, "system-design", entry.name, "README.md")))
      .map((entry) => `system-design/${entry.name}`)
      .sort((a, b) => (a.endsWith("fundamentals") ? -1 : b.endsWith("fundamentals") ? 1 : a.localeCompare(b))),
    math: numberedDirs("math"),
    ownership: ["ownership"],
  };
  for (const id of [...practice.dsa, ...practice.design, ...practice.math, ...practice.ownership]) {
    modules[id] = moduleFrom(id, undefined, AREAS.find((area) => area.id === areaOf(id))!.label);
  }

  const trackLines = parseTrackLines(journey);
  const byTitle = (title: string) => Object.values(modules).find((module) => module.title === title)?.id;
  const tracks: Track[] = trackLines.map((line) => {
    const id = areaOf(line.file.replace(/\/README\.md$/, ""));
    return {
      id,
      title: line.title,
      url: urlOf(line.file),
      weeks: line.weeks,
      needs: line.needs.filter((need) => need !== "none").map((need) => {
        const found = byTitle(need);
        if (!found) throw new Error(`JOURNEY.md: ${line.title} needs "${need}", which isn't a shared unit`);
        return found;
      }),
      modules: stages.find((stage) => stage.name === line.title)?.modules ?? [],
    };
  });

  const switchyard = tableAfter(journey, "| Core module | Switchyard gains | Because |").map(([number, gains, because]) => {
    const module = route.find((id) => id.startsWith(`2-core/${number}-`));
    if (!module) throw new Error(`JOURNEY.md: Switchyard row ${number} has no core module`);
    return { module, number, gains: inline(gains), because: plain(because) };
  });

  const capstones = tableAfter(journey, "| Track | Capstone | Benchmarked for |").map(([track, capstone, benchmarked]) => {
    const link = capstone.match(/^\[(.+)\]\((.+)\)$/);
    if (!link) throw new Error(`JOURNEY.md: bad capstone row for ${track}`);
    return { track, title: link[1], url: urlOf(link[2]), benchmarked: plain(benchmarked) };
  });

  // "Core 08 and Kubernetes and delivery" → the core module and the unit.
  const milestoneModules = (after: string): string[] => {
    if (/^Your track$/i.test(after)) return [];
    return after.split(/ and (?=[A-Z])/).map((part) => {
      const core = part.match(/^Core (\d{2})$/);
      const id = core ? route.find((m) => m.startsWith(`2-core/${core[1]}-`)) : byTitle(part.trim());
      if (!id) throw new Error(`JOURNEY.md: milestone "${after}" names an unknown module`);
      return id;
    });
  };
  const milestones = tableAfter(journey, "| After | About week | You can apply for | Because you've built |").map(([after, week, roles, because]) => ({
    after,
    week,
    roles: plain(roles),
    because: plain(because),
    modules: milestoneModules(after),
  }));

  const stale = Object.keys(RUNS_ON).filter((id) => !modules[id]);
  if (stale.length > 0) throw new Error(`src/lib/hardware.ts names modules that don't exist: ${stale.join(", ")}`);

  const install = tableAfter(journey, "| Before | Install |").map(([before, what]) => ({ before: inline(before), install: inline(what) }));

  return { stages, modules, route, tracks, switchyard, capstones, milestones, install, deepDives, practice };
}

let cached: Catalog | undefined;

export function catalog(): Catalog {
  cached ??= build();
  return cached;
}

// The parts the browser needs to work out progress, without lesson HTML.
export type ClientCatalog = Pick<Catalog, "stages" | "modules" | "route" | "tracks" | "switchyard" | "capstones" | "milestones" | "practice" | "deepDives">;

export function clientCatalog(): ClientCatalog {
  const { stages, modules, route, tracks, switchyard, capstones, milestones, practice, deepDives } = catalog();
  return { stages, modules, route, tracks, switchyard, capstones, milestones, practice, deepDives };
}
