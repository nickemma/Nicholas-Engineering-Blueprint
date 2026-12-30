// Progress worked out from the catalog and the learner's state. Pure functions,
// so the pages agree with each other and the tests can check them. Every number
// is a count of things the learner marked done; nothing is estimated
// (no points, no readiness percentages).
import type { CatalogModule, ClientCatalog, Milestone } from "./catalog.ts";
import type { LearnerState } from "./learner.ts";

export type Status = "done" | "in-progress" | "not-started";

export interface Count {
  done: number;
  total: number;
  percent: number; // whole number, 0–100
  status: Status;
}

function count(done: number, total: number, started: boolean): Count {
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const status: Status = total > 0 && done >= total ? "done" : done > 0 || started ? "in-progress" : "not-started";
  return { done, total, percent, status };
}

const touched = (state: LearnerState, url: string) =>
  Boolean(state.progress[url]?.checks.length) || state.progress[url]?.complete === true;

export function moduleProgress(module: CatalogModule, state: LearnerState): Count {
  const done = module.steps.filter((url) => state.progress[url]?.complete).length;
  const started = module.steps.some((url) => touched(state, url)) || (state.last?.url ?? "").startsWith(module.url);
  return count(done, module.steps.length, started);
}

export function modulesProgress(ids: string[], catalog: ClientCatalog, state: LearnerState): Count {
  const modules = ids.map((id) => catalog.modules[id]).filter(Boolean);
  const done = modules.filter((module) => moduleProgress(module, state).status === "done").length;
  const steps = modules.reduce((sum, module) => sum + module.steps.length, 0);
  const stepsDone = modules.reduce((sum, module) => sum + moduleProgress(module, state).done, 0);
  const started = modules.some((module) => moduleProgress(module, state).status !== "not-started");
  // The percentage is by step, so a long module counts for more than a short one.
  const c = count(stepsDone, steps, started);
  return { ...c, status: modules.length > 0 && done === modules.length ? "done" : c.status };
}

// Finished modules out of the route (the "12 of 35 modules completed" card).
export function routeProgress(catalog: ClientCatalog, state: LearnerState): Count & { modulesDone: number; modules: number } {
  const ids = routeFor(catalog, state);
  const c = modulesProgress(ids, catalog, state);
  const modulesDone = ids.filter((id) => moduleProgress(catalog.modules[id], state).status === "done").length;
  return { ...c, modulesDone, modules: ids.length };
}

// The learner's own route: Foundations (unless they code already and chose the
// test-out), the core, and their track with the shared units it needs. Before
// they pick a track, the core is the whole route.
export function routeFor(catalog: ClientCatalog, state: LearnerState): string[] {
  const stage = (name: string) => catalog.stages.find((s) => s.name === name)?.modules ?? [];
  const foundations = state.onboarding.level && state.onboarding.level !== "new" ? [] : stage("Foundations");
  const track = catalog.tracks.find((t) => t.id === state.onboarding.track);
  return [...foundations, ...stage("The core"), ...(track ? [...track.needs, ...track.modules] : [])];
}

export function lessonsDone(state: LearnerState): number {
  return Object.entries(state.progress).filter(([url, p]) => p.complete && /\/lessons\//.test(url)).length;
}

export interface NextStep {
  module: CatalogModule;
  url: string;
  title: string;
  lessonNumber?: number;
  lessonTotal?: number;
  step?: string; // "Exercises", "Self-check", "Gate" or "Review lab"
}

// Where "Continue learning" goes: the lesson the learner last opened if it
// isn't done, else the next unfinished step of that module, else the first
// unfinished step on their route.
// The pages after a module's lessons. Undefined for a lesson.
function stepName(module: CatalogModule, url: string): string | undefined {
  if (url === module.reviewLab) return "Review lab";
  if (url === module.exercises) return "Exercises";
  if (url === module.selfCheck) return "Self-check";
  if (url === module.gateUrl) return "Gate";
  return undefined;
}

// How long a module takes, in words. A module with one lesson takes as long as
// its lesson, so the lesson's own time is the honest answer.
export function moduleTime(module: Pick<CatalogModule, "weeks" | "lessons">): string | undefined {
  if (module.lessons.length === 1 && module.lessons[0].time) return module.lessons[0].time.replace("~", "About ").replace(/ h$/, " hours").replace(/ min$/, " minutes");
  if (!module.weeks) return undefined;
  if (module.weeks === "<1") return "Under a week";
  return `${module.weeks} week${module.weeks === "1" ? "" : "s"}`;
}

export function nextStep(catalog: ClientCatalog, state: LearnerState): NextStep | undefined {
  const modules = Object.values(catalog.modules);
  const describe = (module: CatalogModule, url: string): NextStep => {
    const lesson = module.lessons.find((l) => l.url === url);
    const counted = module.lessons.filter((l) => l.number > 0).length;
    const step = stepName(module, url);
    return {
      module,
      url,
      title: lesson?.title ?? step ?? module.title,
      step,
      lessonNumber: lesson && lesson.number > 0 ? lesson.number : undefined,
      lessonTotal: lesson ? counted : undefined,
    };
  };
  const last = state.last?.url;
  if (last) {
    const module = modules.find((m) => m.steps.includes(last) || m.lessons.some((l) => l.url === last));
    if (module) {
      if (!state.progress[last]?.complete) return describe(module, last);
      const after = module.steps.find((url) => !state.progress[url]?.complete);
      if (after) return describe(module, after);
    }
  }
  for (const id of routeFor(catalog, state)) {
    const module = catalog.modules[id];
    const after = module.steps.find((url) => !state.progress[url]?.complete);
    if (after) return describe(module, after);
  }
  return undefined;
}

// The next few unfinished lessons after `from` in its module, then the next
// module's first lessons.
export function upNext(catalog: ClientCatalog, state: LearnerState, from: NextStep | undefined, howMany = 3) {
  if (!from) return [];
  const route = routeFor(catalog, state);
  const start = route.indexOf(from.module.id);
  const order = start >= 0 ? route.slice(start) : [from.module.id];
  const out: { url: string; title: string; module: string; time?: string }[] = [];
  for (const id of order) {
    const module = catalog.modules[id];
    for (const lesson of module.lessons) {
      if (lesson.number === 0 && module.lessons.length > 1) continue;
      if (state.progress[lesson.url]?.complete || out.some((o) => o.url === lesson.url)) continue;
      out.push({ url: lesson.url, title: lesson.title, module: module.title, time: lesson.time });
      if (out.length >= howMany) return out;
    }
  }
  return out;
}

export function milestoneReached(milestone: Milestone, catalog: ClientCatalog, state: LearnerState): boolean {
  if (milestone.modules.length === 0) {
    // "Your track": one of the chosen track's capstones is done. A track
    // may offer several; without one marked, its last module is the capstone.
    const track = catalog.tracks.find((t) => t.id === state.onboarding.track);
    if (!track) return false;
    const marked = track.modules.filter((id) => /\/\d+-capstone-/.test(id));
    const capstones = marked.length > 0 ? marked : track.modules.slice(-1);
    return capstones.some((id) => moduleProgress(catalog.modules[id], state).status === "done");
  }
  return milestone.modules.every((id) => moduleProgress(catalog.modules[id], state).status === "done");
}

export function relativeTime(iso: string, now = new Date()): string {
  const seconds = Math.round((now.getTime() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: days > 300 ? "numeric" : undefined });
}
