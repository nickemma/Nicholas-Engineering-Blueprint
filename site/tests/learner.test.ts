// The learner-state logic behind the new UI: merging this browser with the
// account, progress counts, the learner's route, and the gate check.
import assert from "node:assert/strict";
import fs from "node:fs";
import { mock, test } from "node:test";
import { catalog, clientCatalog } from "../src/lib/catalog.ts";
import { checkGateOutput } from "../src/lib/gate-output.ts";
import { activeDays, emptyState, getState, mergeStates, recordEvidence, recordStudy, recordVisit, sameForm, setChecks, setNote, streak, type LearnerState } from "../src/lib/learner.ts";
import { milestoneReached, moduleProgress, moduleTime, nextStep, routeFor, routeProgress } from "../src/lib/progress.ts";

const c = clientCatalog();
const done = (state: LearnerState, urls: string[]) => {
  for (const url of urls) state.progress[url] = { checks: [], complete: true, completedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };
  return state;
};

// Catalog ------------------------------------------------------------------------------

test("the catalog reads the route, stages, tracks and milestones from JOURNEY.md", () => {
  const full = catalog();
  assert.deepEqual(full.stages.slice(0, 2).map((s) => s.name), ["Foundations", "The core"]);
  assert.equal(full.stages[1].modules.length, 8);
  assert.ok(full.tracks.length >= 3);
  for (const track of full.tracks) assert.ok(track.modules.length > 0, `${track.title} has modules`);
  for (const track of full.tracks) assert.ok(full.capstones.some((cap) => cap.track === track.title), `${track.title} has a capstone`);
  assert.ok(full.milestones.some((m) => m.modules.length > 1), 'a milestone names two modules ("Core 08 and …")');
  assert.ok(full.install.length > 0);
  for (const module of Object.values(full.modules)) {
    assert.ok(module.steps.length > 0, `${module.id} has steps`);
    for (const url of module.steps) assert.match(url, /^\/[a-z0-9/_.-]*\/$/, `${module.id}: ${url}`);
  }
});

// Merge -------------------------------------------------------------------------------

test("merging keeps everything done on either side", () => {
  const local = emptyState();
  const remote = emptyState();
  local.progress["/a/"] = { checks: ["1", "2"], complete: false, updatedAt: "2026-12-02T00:00:00Z" };
  remote.progress["/a/"] = { checks: ["2", "3"], complete: true, completedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };
  local.progress["/b/"] = { checks: [], complete: true, completedAt: "2026-12-03T00:00:00Z", updatedAt: "2026-12-03T00:00:00Z" };
  local.bookmarks["/x/"] = { title: "X", createdAt: "2026-12-01T00:00:00Z" };
  remote.bookmarks["/y/"] = { title: "Y", createdAt: "2026-12-01T00:00:00Z" };
  const merged = mergeStates(local, remote);
  assert.deepEqual([...merged.progress["/a/"].checks].sort(), ["1", "2", "3"]);
  assert.equal(merged.progress["/a/"].complete, true);
  assert.equal(merged.progress["/a/"].completedAt, "2026-12-01T00:00:00Z");
  assert.equal(merged.progress["/a/"].updatedAt, "2026-12-02T00:00:00Z");
  assert.equal(merged.progress["/b/"].complete, true);
  assert.deepEqual(Object.keys(merged.bookmarks).sort(), ["/x/", "/y/"]);
});

test("merging keeps the newer note and dedupes activity", () => {
  const local = emptyState();
  const remote = emptyState();
  local.notes["/a/"] = { body: "old", updatedAt: "2026-12-01T00:00:00Z" };
  remote.notes["/a/"] = { body: "new", updatedAt: "2026-12-02T00:00:00Z" };
  local.notes["/b/"] = { body: "only here", updatedAt: "2026-12-01T00:00:00Z" };
  const entry = { kind: "completed" as const, url: "/a/", title: "A", at: "2026-12-01T10:00:00Z" };
  local.activity = [entry];
  remote.activity = [{ ...entry }, { ...entry, kind: "started", at: "2026-12-01T09:00:00Z" }];
  const merged = mergeStates(local, remote);
  assert.equal(merged.notes["/a/"].body, "new");
  assert.equal(merged.notes["/b/"].body, "only here");
  assert.equal(merged.activity.length, 2);
  assert.equal(merged.activity[0].kind, "completed", "newest first");
});

// The database answers with "+00:00" and drops zeros at the end; the browser writes "Z".
test("the same activity isn't listed twice because the two sides write the time differently", () => {
  const local = emptyState();
  const remote = emptyState();
  const entry = { kind: "completed" as const, url: "/a/", title: "A" };
  local.activity = [{ ...entry, at: "2026-12-30T09:10:05.380Z" }, { ...entry, at: "2026-12-30T09:13:51.316Z" }];
  remote.activity = [{ ...entry, at: "2026-12-30T09:13:51.316+00:00" }, { ...entry, at: "2026-12-30T09:10:05.38+00:00" }];
  const merged = mergeStates(local, remote);
  assert.deepEqual(merged.activity.map((a) => a.at), ["2026-12-30T09:13:51.316Z", "2026-12-30T09:10:05.380Z"]);
  assert.equal(sameForm("not a time"), "not a time");
});

test("a new account takes this browser's onboarding; an onboarded account keeps its own", () => {
  const local = emptyState();
  local.onboarding = { goals: ["ai"], level: "codes", track: "ai-infrastructure", done: true };
  local.preferences.theme = "dark";
  // A new profile, as src/lib/account.ts pulls it: no preferences saved yet.
  const fresh = () => ({ ...emptyState(), preferences: {} as LearnerState["preferences"] });
  assert.deepEqual(mergeStates(local, fresh()).onboarding, local.onboarding);
  assert.equal(mergeStates(local, fresh()).preferences.theme, "dark");
  const remote = fresh();
  remote.onboarding = { goals: [], level: "new", done: true };
  remote.preferences = { theme: "light" } as LearnerState["preferences"];
  const merged = mergeStates(local, remote);
  assert.equal(merged.onboarding.level, "new");
  assert.equal(merged.preferences.theme, "light");
  assert.equal(merged.preferences.showStreak, false, "missing keys fall back to the defaults");
});

test("every day somebody works counts, also when they go on with the same page", () => {
  mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 28, 20, 0) });
  const days = () => activeDays(getState().activity).size;
  try {
    recordVisit("/a/", "A");
    setChecks("/a/", "A", ["1"]);
    assert.equal(getState().activity.length, 1, "Monday: started once");
    const next = () => mock.timers.setTime(Date.now() + 24 * 3600 * 1000);
    next(); recordVisit("/a/", "A");
    assert.equal(days(), 2, "Tuesday: opened the same lesson again");
    recordVisit("/a/", "A");
    assert.equal(getState().activity.length, 2, "and a second visit that day adds nothing");
    next(); setChecks("/a/", "A", ["1", "2"]);
    assert.equal(days(), 3, "Wednesday: the page was still open, one more step ticked");
    next(); setNote("/a/", "note", "A");
    assert.equal(days(), 4, "Thursday: only a note");
    next(); recordEvidence("/g/", "Gate", { passed: false, summary: {}, output: "FAIL" });
    assert.equal(days(), 5, "Friday: the gate didn't pass, but it was work");
    next(); recordStudy("/e/", "Exercises");
    assert.equal(days(), 6, "Saturday: exercises");
    next();
    assert.equal(days(), 6, "Sunday: nothing");
  } finally {
    mock.timers.reset();
  }
});

test("a streak counts consecutive active days ending today or yesterday", () => {
  const today = new Date(2026, 11, 16, 12);
  const at = (d: number) => new Date(2026, 11, d, 10).toISOString();
  const activity = [16, 15, 14, 12].map((d) => ({ kind: "completed" as const, url: "/a/", title: "A", at: at(d) }));
  assert.equal(streak(activity, today), 3);
  assert.equal(streak(activity.slice(1), today), 2, "yesterday still counts");
  assert.equal(streak([], today), 0);
});

// Progress -----------------------------------------------------------------------------

test("a module is in progress after one step and done after all of them", () => {
  const module = c.modules[c.route[0]];
  assert.equal(moduleProgress(module, emptyState()).status, "not-started");
  const some = done(emptyState(), module.steps.slice(0, 1));
  const partial = moduleProgress(module, some);
  assert.equal(partial.done, 1);
  assert.equal(partial.status, module.steps.length > 1 ? "in-progress" : "done");
  assert.equal(moduleProgress(module, done(emptyState(), module.steps)).status, "done");
  assert.equal(moduleProgress(module, done(emptyState(), module.steps)).percent, 100);
});

test("the route skips Foundations for learners who code, and adds the chosen track", () => {
  const foundations = c.stages.find((s) => s.name === "Foundations")!.modules;
  const core = c.stages.find((s) => s.name === "The core")!.modules;
  const beginner = routeFor(c, emptyState());
  assert.deepEqual(beginner, [...foundations, ...core]);
  const coder = emptyState();
  coder.onboarding = { goals: [], level: "experienced", track: c.tracks[0].id };
  const route = routeFor(c, coder);
  assert.equal(route[0], core[0]);
  for (const id of [...c.tracks[0].needs, ...c.tracks[0].modules]) assert.ok(route.includes(id), id);
  assert.equal(routeProgress(c, coder).modules, route.length);
});

test("continue goes to the last unfinished page, then the next step on the route", () => {
  const fresh = nextStep(c, emptyState())!;
  assert.equal(fresh.url, c.modules[c.route[0]].steps[0]);
  const module = c.modules[c.route[1]];
  const state = done(emptyState(), [module.steps[0]]);
  state.last = { url: module.steps[0], title: "x", at: "2026-12-01T00:00:00Z" };
  assert.equal(nextStep(c, state)!.url, module.steps[1] ?? module.steps[0]);
  state.last = { url: module.steps.at(-1)!, title: "x", at: "2026-12-01T00:00:00Z" };
  assert.equal(nextStep(c, state)!.url, module.steps.at(-1));
});

test("after a module's lessons, the dashboard names the page it sends you to", () => {
  const module = c.modules["1-foundations/01-set-up-your-machine"];
  const lesson = module.lessons[0].url;
  const state = done(emptyState(), [lesson]);
  state.last = { url: lesson, title: "x", at: "2026-12-01T00:00:00Z" };
  const next = nextStep(c, state)!;
  assert.deepEqual([next.url, next.title, next.step], [module.exercises, "Exercises", "Exercises"]);
  assert.equal(moduleTime(module), "About 45 minutes", "one lesson: the module takes as long as its lesson");
  assert.equal(moduleTime({ weeks: "1", lessons: [] }), "1 week");
});

test("a milestone is reached only when every module it names is done", () => {
  const milestone = c.milestones.find((m) => m.modules.length > 1)!;
  const [first, ...rest] = milestone.modules;
  const half = done(emptyState(), c.modules[first].steps);
  assert.equal(milestoneReached(milestone, c, half), false);
  const all = done(half, rest.flatMap((id) => c.modules[id].steps));
  assert.equal(milestoneReached(milestone, c, all), true);
});

// Gate evidence --------------------------------------------------------------------------

const core07Gate = fs.readFileSync(
  new URL("../../2-core/07-distributed-systems-fundamentals/evidence/lessons/08-gate.txt", import.meta.url),
  "utf8",
);

test("a passing gate passes even when its negative control prints FAIL", () => {
  assert.match(core07Gate, /^FAIL /m, "the captured run has the expected FAIL line");
  const result = checkGateOutput(`${core07Gate}gate exit: 0\n`);
  assert.equal(result.passed, true);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.failures, []);
});

test("a non-zero exit fails and lists the FAIL lines", () => {
  const result = checkGateOutput(`${core07Gate}gate exit: 1\n`);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.failures, ["FAIL isolated leader acknowledged after local append"]);
});

test("output without an exit line, or empty output, doesn't count", () => {
  assert.equal(checkGateOutput(core07Gate).passed, false);
  assert.equal(checkGateOutput(core07Gate).exitCode, undefined);
  assert.equal(checkGateOutput("").passed, false);
  assert.equal(checkGateOutput("gate exit: 0\r\n").passed, true, "Windows line endings");
  assert.equal(checkGateOutput("gate exit: 0\ngate exit: 2\n").passed, false, "the last exit line wins");
});
