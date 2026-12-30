// The learner's own state, kept in this browser. The site works fully without
// an account; signing in copies this state to Supabase and keeps
// the two in step (src/lib/account.ts). Nothing here is course content.
//
// Every change goes through `update`, which saves, tells listeners on this page
// and other tabs, and hands the changed record to the sync hook.

export interface PageProgress {
  checks: string[];
  complete: boolean;
  completedAt?: string;
  updatedAt: string;
}

export interface Bookmark {
  title: string;
  createdAt: string;
}

export interface Note {
  body: string;
  updatedAt: string;
}

export type ActivityKind = "started" | "completed" | "reopened" | "bookmarked" | "evidence";

export interface Activity {
  kind: ActivityKind;
  url: string;
  title: string;
  at: string;
}

export interface Evidence {
  passed: boolean;
  summary: Record<string, unknown>;
  output: string;
  recordedAt: string;
}

export type TextSize = "small" | "medium" | "large";
export type Theme = "light" | "dark" | "system";

export interface Preferences {
  theme: Theme;
  textSize: TextSize;
  highContrast: boolean;
  reducedMotion: boolean;
  dyslexiaFont: boolean;
  // streaks are optional and off by default.
  showStreak: boolean;
}

export interface Onboarding {
  goals: string[];
  level?: "new" | "codes" | "experienced";
  track?: string; // a track id from the catalog, or "undecided"
  done?: boolean;
}

export interface LearnerState {
  progress: Record<string, PageProgress>;
  bookmarks: Record<string, Bookmark>;
  notes: Record<string, Note>;
  activity: Activity[];
  evidence: Record<string, Evidence>;
  last?: { url: string; title: string; at: string };
  preferences: Preferences;
  onboarding: Onboarding;
}

export const DEFAULT_PREFERENCES: Preferences = {
  theme: "system",
  textSize: "medium",
  highContrast: false,
  reducedMotion: false,
  dyslexiaFont: false,
  showStreak: false,
};

// One key per part, so an old browser's progress (blueprint.progress.v1, from
// the first lesson page) carries over.
const KEYS = {
  progress: "blueprint.progress.v1",
  bookmarks: "blueprint.bookmarks.v1",
  notes: "blueprint.notes.v1",
  activity: "blueprint.activity.v1",
  evidence: "blueprint.evidence.v1",
  last: "blueprint.last.v1",
  preferences: "blueprint.preferences.v1",
  onboarding: "blueprint.onboarding.v1",
} as const;

export const MAX_ACTIVITY = 500;

export function emptyState(): LearnerState {
  return {
    progress: {},
    bookmarks: {},
    notes: {},
    activity: [],
    evidence: {},
    preferences: { ...DEFAULT_PREFERENCES },
    onboarding: { goals: [] },
  };
}

// Browser only: Node 22+ has an experimental global localStorage that warns when
// touched, and the build renders islands in Node.
const hasStorage = () => typeof window !== "undefined" && typeof window.localStorage !== "undefined";

function read<T>(key: string, fallback: T): T {
  if (!hasStorage()) return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

// Progress written by the first version of the rail has no updatedAt.
function normaliseProgress(raw: Record<string, Partial<PageProgress>>): Record<string, PageProgress> {
  const out: Record<string, PageProgress> = {};
  for (const [url, entry] of Object.entries(raw ?? {})) {
    out[url] = {
      checks: Array.isArray(entry.checks) ? entry.checks.filter((c) => typeof c === "string") : [],
      complete: entry.complete === true,
      completedAt: entry.completedAt,
      updatedAt: entry.updatedAt ?? new Date(0).toISOString(),
    };
  }
  return out;
}

export function loadState(): LearnerState {
  const base = emptyState();
  return {
    progress: normaliseProgress(read(KEYS.progress, {})),
    bookmarks: read(KEYS.bookmarks, {}),
    notes: read(KEYS.notes, {}),
    activity: read(KEYS.activity, []),
    evidence: read(KEYS.evidence, {}),
    last: read(KEYS.last, undefined),
    preferences: { ...base.preferences, ...read(KEYS.preferences, {}) },
    onboarding: { ...base.onboarding, ...read(KEYS.onboarding, {}) },
  };
}

let state: LearnerState | undefined;
const listeners = new Set<() => void>();

export function getState(): LearnerState {
  state ??= loadState();
  return state;
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const listener of listeners) listener();
}

// Another tab changed something: reload and repaint.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key && Object.values(KEYS).includes(event.key as any)) {
      state = loadState();
      notify();
    }
  });
}

export type Change =
  | { table: "progress"; url: string; value: PageProgress | null }
  | { table: "bookmarks"; url: string; value: Bookmark | null }
  | { table: "notes"; url: string; value: Note | null }
  | { table: "activity"; value: Activity }
  | { table: "evidence"; url: string; value: Evidence | null }
  | { table: "profile" };

let syncHook: ((change: Change) => void) | undefined;

// src/lib/account.ts registers itself here when the learner signs in.
export function onChange(hook: ((change: Change) => void) | undefined) {
  syncHook = hook;
}

function save(part: keyof typeof KEYS) {
  if (!hasStorage()) return;
  try {
    localStorage.setItem(KEYS[part], JSON.stringify(getState()[part]));
  } catch {
    // Storage full or blocked (private mode): the page keeps working for
    // this visit; nothing else to do.
  }
}

function update(parts: (keyof typeof KEYS)[], changes: Change[]) {
  state = { ...getState() };
  for (const part of parts) save(part);
  notify();
  for (const change of changes) syncHook?.(change);
}

const now = () => new Date().toISOString();

// The database writes a time as "2026-12-30T09:13:51.316+00:00" and the browser
// writes "2026-12-30T09:13:51.316Z". They're compared as text, so both sides use
// the browser's form.
export function sameForm(at: string): string {
  const time = Date.parse(at);
  return Number.isNaN(time) ? at : new Date(time).toISOString();
}

function log(kind: ActivityKind, url: string, title: string): Activity {
  const entry = { kind, url, title, at: now() };
  getState().activity = [entry, ...getState().activity].slice(0, MAX_ACTIVITY);
  return entry;
}

// Progress ------------------------------------------------------------------

const hasStarted = (url: string) => getState().activity.some((a) => a.url === url && a.kind === "started");

// Days count as studied by what's in the activity list. Going on with a page
// from an earlier day must count too, so the first work of each day is written
// down, as "started" on that day. Progress shows it as "Continued".
const studiedToday = () => {
  const today = localDay(new Date());
  return getState().activity.some((a) => localDay(new Date(a.at)) === today);
};
const studied = (url: string, title: string): Change[] =>
  studiedToday() ? [] : [{ table: "activity", value: log("started", url, title) }];

export function recordStudy(url: string, title: string) {
  const changes = studied(url, title);
  if (changes.length > 0) update(["activity"], changes);
}

export function setChecks(url: string, title: string, checks: string[]) {
  const s = getState();
  const before = s.progress[url];
  const entry: PageProgress = {
    checks: [...new Set(checks)],
    complete: false,
    updatedAt: now(),
  };
  s.progress = { ...s.progress, [url]: entry };
  const changes: Change[] = [{ table: "progress", url, value: entry }];
  if (before?.complete) changes.push({ table: "activity", value: log("reopened", url, title) });
  else if (!before && checks.length > 0 && !hasStarted(url)) changes.push({ table: "activity", value: log("started", url, title) });
  else changes.push(...studied(url, title));
  update(["progress", "activity"], changes);
}

export function setComplete(url: string, title: string, complete: boolean) {
  const s = getState();
  const before = s.progress[url];
  if ((before?.complete ?? false) === complete) return;
  const at = now();
  const entry: PageProgress = {
    checks: before?.checks ?? [],
    complete,
    completedAt: complete ? at : undefined,
    updatedAt: at,
  };
  s.progress = { ...s.progress, [url]: entry };
  const activity = log(complete ? "completed" : "reopened", url, title);
  update(["progress", "activity"], [{ table: "progress", url, value: entry }, { table: "activity", value: activity }]);
}

export const isComplete = (url: string) => getState().progress[url]?.complete === true;

// Where the learner was last: the "Continue learning" card.
export function recordVisit(url: string, title: string) {
  const s = getState();
  s.last = { url, title, at: now() };
  const changes: Change[] = [];
  if (!s.progress[url] && !hasStarted(url)) {
    changes.push({ table: "activity", value: log("started", url, title) });
  } else changes.push(...studied(url, title));
  update(["last", "activity"], changes);
}

// Bookmarks and notes ---------------------------------------------------------

export function toggleBookmark(url: string, title: string): boolean {
  const s = getState();
  const bookmarks = { ...s.bookmarks };
  const changes: Change[] = [];
  if (bookmarks[url]) {
    delete bookmarks[url];
    changes.push({ table: "bookmarks", url, value: null });
  } else {
    bookmarks[url] = { title, createdAt: now() };
    changes.push({ table: "bookmarks", url, value: bookmarks[url] });
    changes.push({ table: "activity", value: log("bookmarked", url, title) });
  }
  s.bookmarks = bookmarks;
  update(["bookmarks", "activity"], changes);
  return Boolean(bookmarks[url]);
}

export function setNote(url: string, body: string, title: string) {
  const s = getState();
  const notes = { ...s.notes };
  const trimmed = body.slice(0, 20000);
  const value = trimmed.trim() ? { body: trimmed, updatedAt: now() } : null;
  if (value) notes[url] = value;
  else delete notes[url];
  s.notes = notes;
  update(["notes", "activity"], [{ table: "notes", url, value }, ...studied(url, title)]);
}

// Gate evidence ------------------------------------------------------

export function recordEvidence(url: string, title: string, evidence: Omit<Evidence, "recordedAt">) {
  const s = getState();
  const value = { ...evidence, recordedAt: now() };
  s.evidence = { ...s.evidence, [url]: value };
  const changes: Change[] = [{ table: "evidence", url, value }];
  if (value.passed) changes.push({ table: "activity", value: log("evidence", url, title) });
  else changes.push(...studied(url, title));
  update(["evidence", "activity"], changes);
}

// Preferences and onboarding ------------------------------------------------------

export function setPreferences(patch: Partial<Preferences>) {
  const s = getState();
  s.preferences = { ...s.preferences, ...patch };
  applyPreferences(s.preferences);
  update(["preferences"], [{ table: "profile" }]);
}

export function setOnboarding(patch: Partial<Onboarding>) {
  const s = getState();
  s.onboarding = { ...s.onboarding, ...patch };
  update(["onboarding"], [{ table: "profile" }]);
}

// Whose copy this browser holds. Without a name, it's work that somebody did
// without an account, and it moves into the account that signs in next.
const OWNER = "blueprint.owner.v1";

// Called before this browser's copy is merged with an account. A copy that
// belongs to another learner is removed: on a shared computer, their notes
// must not end up in this account.
export function claimLocal(userId: string) {
  if (!hasStorage()) return;
  const owner = localStorage.getItem(OWNER);
  if (owner && owner !== userId) clearLocal();
  localStorage.setItem(OWNER, userId);
}

// Settings → Clear local data, and signing out.
export function clearLocal() {
  if (hasStorage()) localStorage.removeItem(OWNER);
  if (hasStorage()) for (const key of Object.values(KEYS)) localStorage.removeItem(key);
  if (hasStorage()) localStorage.removeItem("blueprint.theme");
  state = emptyState();
  applyPreferences(state.preferences);
  notify();
}

// Replace everything (after merging with the account on sign-in).
export function replaceState(next: LearnerState) {
  state = next;
  for (const part of Object.keys(KEYS) as (keyof typeof KEYS)[]) save(part);
  applyPreferences(next.preferences);
  notify();
}

// Theme, text size, contrast, motion and font go on <html> as data attributes;
// the inline script in the layouts does the same before first paint.
export function applyPreferences(p: Preferences) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (p.theme === "system") {
    delete root.dataset.theme;
    localStorage.removeItem("blueprint.theme");
  } else {
    root.dataset.theme = p.theme;
    localStorage.setItem("blueprint.theme", p.theme);
  }
  root.dataset.textSize = p.textSize;
  root.toggleAttribute("data-high-contrast", p.highContrast);
  root.toggleAttribute("data-reduced-motion", p.reducedMotion);
  root.toggleAttribute("data-dyslexia-font", p.dyslexiaFont);
}

// Derived numbers -------------------------------------------------------------

// Calendar days (in the learner's time zone) with any activity.
export function activeDays(activity: Activity[]): Set<string> {
  return new Set(activity.map((entry) => localDay(new Date(entry.at))));
}

export function localDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// Days in a row up to today (or yesterday, so the streak isn't lost before the
// learner has studied today).
export function streak(activity: Activity[], today = new Date()): number {
  const days = activeDays(activity);
  const cursor = new Date(today);
  if (!days.has(localDay(cursor))) cursor.setDate(cursor.getDate() - 1);
  let count = 0;
  while (days.has(localDay(cursor))) {
    count++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return count;
}

// Monday to Sunday of the week containing `today`.
export function weekOf(today = new Date()): Date[] {
  const monday = new Date(today);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => {
    const day = new Date(monday);
    day.setDate(monday.getDate() + i);
    return day;
  });
}

// Merge two copies of the state (this browser and the account). Nothing the
// learner did on either side is lost: completion and checks are unions,
// bookmarks are unions, notes and evidence keep the newer copy, and activity is
// the union by (kind, url, at).
export function mergeStates(local: LearnerState, remote: LearnerState): LearnerState {
  const progress: Record<string, PageProgress> = { ...remote.progress };
  for (const [url, mine] of Object.entries(local.progress)) {
    const theirs = progress[url];
    if (!theirs) {
      progress[url] = mine;
      continue;
    }
    const complete = mine.complete || theirs.complete;
    progress[url] = {
      checks: [...new Set([...theirs.checks, ...mine.checks])],
      complete,
      completedAt: complete ? [mine.completedAt, theirs.completedAt].filter(Boolean).sort()[0] : undefined,
      updatedAt: mine.updatedAt > theirs.updatedAt ? mine.updatedAt : theirs.updatedAt,
    };
  }
  const newer = <T extends { updatedAt?: string; recordedAt?: string }>(a: Record<string, T>, b: Record<string, T>) => {
    const out = { ...b };
    for (const [url, mine] of Object.entries(a)) {
      const theirs = out[url];
      const stamp = (x: T) => x.updatedAt ?? x.recordedAt ?? "";
      if (!theirs || stamp(mine) > stamp(theirs)) out[url] = mine;
    }
    return out;
  };
  const seen = new Set<string>();
  const activity = [...local.activity, ...remote.activity]
    .map((entry) => ({ ...entry, at: sameForm(entry.at) }))
    .filter((entry) => {
      const key = `${entry.kind}|${entry.url}|${entry.at}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .slice(0, MAX_ACTIVITY);
  const last = [local.last, remote.last].filter(Boolean).sort((a, b) => (a!.at < b!.at ? 1 : -1))[0];
  return {
    progress,
    bookmarks: { ...remote.bookmarks, ...local.bookmarks },
    notes: newer(local.notes, remote.notes),
    activity,
    evidence: newer(local.evidence, remote.evidence),
    last,
    // The account's preferences and onboarding win once they exist; a new
    // account takes this browser's.
    preferences: remote.onboarding.done || Object.keys(remote.preferences).length > 0
      ? { ...DEFAULT_PREFERENCES, ...local.preferences, ...remote.preferences }
      : local.preferences,
    onboarding: remote.onboarding.done ? remote.onboarding : local.onboarding,
  };
}
