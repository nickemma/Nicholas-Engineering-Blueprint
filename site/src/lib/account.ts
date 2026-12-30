// Accounts: Supabase Auth from the browser, with Row Level Security as the only
// guard. The site works without any of this. If Supabase isn't
// configured, or can't be reached (for example a paused free-tier project),
// account pages say so and lessons carry on with progress in this browser.
import type { Session, SupabaseClient, User } from "@supabase/supabase-js";
import {
  claimLocal,
  clearLocal,
  emptyState,
  getState,
  mergeStates,
  onChange,
  replaceState,
  type Change,
  type LearnerState,
  sameForm,
} from "./learner.ts";
import { safePath } from "./safe-path.ts";

const URL_ = import.meta.env.PUBLIC_SUPABASE_URL as string | undefined;
const KEY = import.meta.env.PUBLIC_SUPABASE_ANON_KEY as string | undefined;

export const accountsConfigured = Boolean(URL_ && KEY);

export type AccountStatus =
  | { kind: "loading" }
  | { kind: "unconfigured" } // this build has no Supabase project
  | { kind: "unavailable"; reason: string } // configured, but not answering
  | { kind: "signed-out" }
  | { kind: "signed-in"; user: User };

let client: SupabaseClient | undefined;
let status: AccountStatus = accountsConfigured ? { kind: "loading" } : { kind: "unconfigured" };
const listeners = new Set<() => void>();

export const getStatus = () => status;
export function subscribeStatus(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function setStatus(next: AccountStatus) {
  status = next;
  for (const listener of listeners) listener();
}

async function supabase(): Promise<SupabaseClient> {
  if (!accountsConfigured) throw new Error("Accounts aren't set up on this copy of the site.");
  if (!client) {
    const { createClient } = await import("@supabase/supabase-js");
    client = createClient(URL_!, KEY!, {
      auth: { flowType: "pkce", detectSessionInUrl: true, persistSession: true, autoRefreshToken: true },
    });
  }
  return client;
}

// Supabase answers its health endpoint without a session. A paused project or
// an outage shows up here instead of as a confusing sign-in error.
async function reachable(): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(`${URL_}/auth/v1/health`, { headers: { apikey: KEY! }, signal: controller.signal });
    return response.ok ? undefined : `the sign-in service answered ${response.status}`;
  } catch {
    return navigator.onLine === false ? "you're offline" : "the sign-in service isn't answering";
  } finally {
    clearTimeout(timer);
  }
}

// "Remember me" unticked: the session ends when the browser closes. Supabase
// keeps sessions in localStorage, so a session cookie (no expiry) marks that
// this browser session is the one that signed in.
const FORGET = "blueprint.forget-session";
const ALIVE = "blueprint_session_alive";

export function rememberSession(remember: boolean) {
  if (remember) localStorage.removeItem(FORGET);
  else localStorage.setItem(FORGET, "1");
  document.cookie = `${ALIVE}=1; path=/; SameSite=Lax`;
}

const sessionExpired = () =>
  localStorage.getItem(FORGET) === "1" && !document.cookie.split("; ").some((c) => c.startsWith(`${ALIVE}=`));

let started = false;

// Called once per page by the layout. Cheap when accounts aren't configured.
export async function startAccounts() {
  if (started || !accountsConfigured) return;
  started = true;
  const sb = await supabase();
  // A stored session means the learner signed in before: start syncing at once
  // and check health in the background.
  let { data } = await sb.auth.getSession();
  if (data.session && sessionExpired()) {
    // Send what the account doesn't have yet, then leave nothing behind.
    await sync(data.session.user.id).catch(() => undefined);
    await sb.auth.signOut({ scope: "local" });
    leave();
    localStorage.removeItem(FORGET);
    data = { session: null };
  }
  if (data.session) {
    await signedIn(data.session);
  } else {
    const problem = await reachable();
    setStatus(problem ? { kind: "unavailable", reason: problem } : { kind: "signed-out" });
  }
  sb.auth.onAuthStateChange((event, session) => {
    if (event === "SIGNED_OUT") {
      onChange(undefined);
      setStatus({ kind: "signed-out" });
    } else if (session && (event === "SIGNED_IN" || event === "INITIAL_SESSION") && status.kind !== "signed-in") {
      // Don't await inside the callback (supabase-js holds a lock during it).
      setTimeout(() => signedIn(session), 0);
    } else if (session && event === "USER_UPDATED") {
      setStatus({ kind: "signed-in", user: session.user });
    }
  });
}

async function sync(userId: string) {
  claimLocal(userId);
  const remote = await pull(userId);
  const merged = mergeStates(getState(), remote);
  replaceState(merged);
  await pushAll(userId, merged, remote);
  synced = true;
}

// The account has everything once a sync has worked and no change is waiting.
// Only then can this browser's copy go. Otherwise it stays, under its owner's
// name, and nobody else's account takes it in.
let synced = false;
function leave() {
  onChange(undefined);
  if (synced && pending.size === 0) clearLocal();
}

async function signedIn(session: Session) {
  setStatus({ kind: "signed-in", user: session.user });
  try {
    await sync(session.user.id);
  } catch (error) {
    console.warn("Couldn't sync with your account; progress stays in this browser for now.", error);
  }
  onChange((change) => queue(change, session.user.id));
}

// Sign-in, sign-up and password recovery -----------------------------------------

const here = () => window.location.origin;

export async function signInWithPassword(email: string, password: string) {
  const sb = await supabase();
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error(friendly(error.message));
}

export async function signUp(name: string, email: string, password: string) {
  const sb = await supabase();
  const { data, error } = await sb.auth.signUp({
    email,
    password,
    options: { data: { name }, emailRedirectTo: `${here()}/auth/callback/?next=/welcome/` },
  });
  if (error) throw new Error(friendly(error.message));
  // With confirmations on, there's no session until the link is clicked.
  return { needsConfirmation: !data.session };
}

export async function resendConfirmation(email: string) {
  const sb = await supabase();
  const { error } = await sb.auth.resend({
    type: "signup",
    email,
    options: { emailRedirectTo: `${here()}/auth/callback/?next=/welcome/` },
  });
  if (error) throw new Error(friendly(error.message));
}

export async function signInWithProvider(provider: "github" | "google") {
  const sb = await supabase();
  const { error } = await sb.auth.signInWithOAuth({
    provider,
    options: { redirectTo: `${here()}/auth/callback/?next=/dashboard/` },
  });
  if (error) throw new Error(friendly(error.message));
}

export async function sendPasswordReset(email: string) {
  const sb = await supabase();
  const { error } = await sb.auth.resetPasswordForEmail(email, {
    redirectTo: `${here()}/auth/callback/?next=/reset-password/new/`,
  });
  if (error) throw new Error(friendly(error.message));
}

// A new account goes to the questions about goal and track, unless this browser
// has answered them already.
export const afterSignUp = () => (getState().onboarding.done ? "/dashboard/" : "/welcome/");

export async function verifyEmailCode(email: string, token: string, kind: "signup" | "reset") {
  const sb = await supabase();
  const { data, error } = await sb.auth.verifyOtp({ email, token, type: kind === "reset" ? "recovery" : "email" });
  if (error?.code === "otp_expired") throw new Error("That code is invalid or has expired. Use the latest email or request a new code.");
  if (error) throw new Error(friendly(error.message));
  if (!data.session) throw new Error("The code could not sign you in. Request a new code and try again.");
  return kind === "reset" ? "/reset-password/new/" : afterSignUp();
}

export async function updatePassword(password: string, currentPassword?: string) {
  const sb = await supabase();
  const { error } = await sb.auth.updateUser({ password, current_password: currentPassword });
  if (error?.code === "current_password_mismatch") throw new Error("Your current password is incorrect.");
  if (error?.code === "current_password_required") throw new Error("Enter your current password in Settings or request a new password reset code.");
  if (error) throw new Error(friendly(error.message));
}

export async function updateDisplayName(name: string) {
  const sb = await supabase();
  const user = status.kind === "signed-in" ? status.user : undefined;
  if (!user) throw new Error("Sign in first.");
  const { error } = await sb.from("profiles").update({ display_name: name.slice(0, 80) }).eq("id", user.id);
  if (error) throw new Error(friendly(error.message));
  await sb.auth.updateUser({ data: { name: name.slice(0, 80) } });
}

export async function signOut() {
  const sb = await supabase();
  await flush();
  const { error } = await sb.auth.signOut();
  // Without a connection the library keeps the session, and the learner would
  // only look signed out. Signing out of this device works without the network.
  if (error) await sb.auth.signOut({ scope: "local" });
  leave();
}

// The OAuth and email-link callback page: finish the code exchange, then go on.
export async function finishRedirect(): Promise<string> {
  const sb = await supabase();
  const params = new URLSearchParams(window.location.search);
  const failure = params.get("error_description") ?? new URLSearchParams(window.location.hash.slice(1)).get("error_description");
  if (failure) throw new Error(failure);
  // With detectSessionInUrl, the client exchanges ?code= for a session while
  // it starts; getSession waits for that to finish.
  const { data, error } = await sb.auth.getSession();
  if (error) throw new Error(friendly(error.message));
  if (!data.session) throw new Error("That link has expired or was already used. Sign in, or ask for a new link.");
  const next = safePath(params.get("next"));
  return next === "/welcome/" ? afterSignUp() : next;
}

function friendly(message: string): string {
  if (/invalid login credentials/i.test(message)) return "That email and password don't match an account.";
  if (/email not confirmed/i.test(message)) return "Confirm your email first: open the link we sent you.";
  if (/already registered|already been registered/i.test(message)) return "There's already an account with that email. Sign in instead.";
  if (/provider is not enabled|unsupported provider/i.test(message)) return "That sign-in option isn't switched on yet. Use email and password for now.";
  if (/rate limit|too many/i.test(message)) return "Too many attempts. Wait a minute and try again.";
  if (/failed to fetch|network/i.test(message)) return "Couldn't reach the sign-in service. Your lessons and progress still work in this browser.";
  return message;
}

// Data & privacy (Edge Functions) -----------------------------------------------

async function callFunction(name: string, body: unknown): Promise<Response> {
  const sb = await supabase();
  const { data } = await sb.auth.getSession();
  if (!data.session) throw new Error("Sign in first.");
  const response = await fetch(`${URL_}/functions/v1/${name}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${data.session.access_token}`, apikey: KEY!, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(detail.error ?? `The request failed (${response.status}).`);
  }
  return response;
}

export async function exportAccountData(): Promise<Blob> {
  await flush();
  const response = await callFunction("export-data", {});
  return new Blob([await response.text()], { type: "application/json" });
}

export async function deleteAccount() {
  await callFunction("delete-account", { confirm: "DELETE" });
  const sb = await supabase();
  onChange(undefined);
  await sb.auth.signOut({ scope: "local" });
  clearLocal();
}

// Sync --------------------------------------------------------------------------

async function pull(userId: string): Promise<LearnerState> {
  const sb = await supabase();
  const [profile, progress, bookmarks, notes, activity, evidence] = await Promise.all([
    sb.from("profiles").select("onboarding, preferences").eq("id", userId).maybeSingle(),
    sb.from("lesson_progress").select("page_url, checks, complete, completed_at, updated_at"),
    sb.from("bookmarks").select("page_url, title, created_at"),
    sb.from("notes").select("page_url, body, updated_at"),
    sb.from("activity").select("kind, page_url, title, at").order("at", { ascending: false }).limit(500),
    sb.from("evidence").select("page_url, passed, summary, output, recorded_at"),
  ]);
  for (const result of [profile, progress, bookmarks, notes, activity, evidence]) {
    if (result.error) throw result.error;
  }
  const state = emptyState();
  state.preferences = (profile.data?.preferences ?? {}) as any;
  state.onboarding = { goals: [], ...(profile.data?.onboarding ?? {}) };
  for (const row of progress.data ?? []) {
    state.progress[row.page_url] = {
      checks: row.checks,
      complete: row.complete,
      completedAt: row.completed_at ? sameForm(row.completed_at) : undefined,
      updatedAt: sameForm(row.updated_at),
    };
  }
  for (const row of bookmarks.data ?? []) state.bookmarks[row.page_url] = { title: row.title, createdAt: sameForm(row.created_at) };
  for (const row of notes.data ?? []) state.notes[row.page_url] = { body: row.body, updatedAt: sameForm(row.updated_at) };
  state.activity = (activity.data ?? []).map((row) => ({ kind: row.kind, url: row.page_url, title: row.title, at: sameForm(row.at) }));
  for (const row of evidence.data ?? []) {
    state.evidence[row.page_url] = { passed: row.passed, summary: row.summary, output: row.output, recordedAt: sameForm(row.recorded_at) };
  }
  return state;
}

// After merging on sign-in, send up whatever the account didn't have.
async function pushAll(userId: string, merged: LearnerState, remote: LearnerState) {
  const changes: Change[] = [{ table: "profile" }];
  for (const [url, value] of Object.entries(merged.progress)) {
    const theirs = remote.progress[url];
    if (!theirs || theirs.complete !== value.complete || theirs.checks.length !== value.checks.length) {
      changes.push({ table: "progress", url, value });
    }
  }
  for (const [url, value] of Object.entries(merged.bookmarks)) if (!remote.bookmarks[url]) changes.push({ table: "bookmarks", url, value });
  for (const [url, value] of Object.entries(merged.notes)) if (remote.notes[url]?.updatedAt !== value.updatedAt) changes.push({ table: "notes", url, value });
  for (const [url, value] of Object.entries(merged.evidence)) if (remote.evidence[url]?.recordedAt !== value.recordedAt) changes.push({ table: "evidence", url, value });
  const known = new Set(remote.activity.map((a) => `${a.kind}|${a.url}|${a.at}`));
  for (const value of merged.activity) if (!known.has(`${value.kind}|${value.url}|${value.at}`)) changes.push({ table: "activity", value });
  for (const change of changes) queue(change, userId);
  await flush();
}

// Changes wait in a small queue so a burst of ticks is one round of requests,
// and a failed send (offline, paused project) is retried later. The queue is
// lost if the tab closes first; the next sign-in merge sends it again from
// this browser's copy.
const pending = new Map<string, { change: Change; userId: string }>();
let timer: ReturnType<typeof setTimeout> | undefined;

function queue(change: Change, userId: string) {
  const key = change.table === "activity" ? `activity|${change.value.kind}|${change.value.url}|${change.value.at}` : change.table === "profile" ? "profile" : `${change.table}|${change.url}`;
  pending.set(key, { change, userId });
  clearTimeout(timer);
  timer = setTimeout(() => void flush(), 800);
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => void flush());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flush();
  });
}

let flushing: Promise<void> | undefined;

export async function flush(): Promise<void> {
  if (flushing) return flushing;
  if (pending.size === 0 || !client) return;
  flushing = (async () => {
    const batch = [...pending.entries()];
    pending.clear();
    for (const [key, { change, userId }] of batch) {
      try {
        await send(change, userId);
      } catch (error) {
        pending.set(key, { change, userId });
        console.warn("Account sync will retry:", error);
      }
    }
  })();
  try {
    await flushing;
  } finally {
    flushing = undefined;
  }
}

async function send(change: Change, userId: string) {
  const sb = client!;
  const check = ({ error }: { error: { message: string } | null }) => {
    if (error) throw new Error(error.message);
  };
  switch (change.table) {
    case "profile": {
      const s = getState();
      check(await sb.from("profiles").update({ preferences: s.preferences, onboarding: s.onboarding }).eq("id", userId));
      return;
    }
    case "progress":
      if (!change.value) return check(await sb.from("lesson_progress").delete().eq("page_url", change.url));
      return check(
        await sb.from("lesson_progress").upsert({
          user_id: userId,
          page_url: change.url,
          checks: change.value.checks,
          complete: change.value.complete,
          completed_at: change.value.completedAt ?? null,
        }),
      );
    case "bookmarks":
      if (!change.value) return check(await sb.from("bookmarks").delete().eq("page_url", change.url));
      return check(await sb.from("bookmarks").upsert({ user_id: userId, page_url: change.url, title: change.value.title, created_at: change.value.createdAt }));
    case "notes":
      if (!change.value) return check(await sb.from("notes").delete().eq("page_url", change.url));
      return check(await sb.from("notes").upsert({ user_id: userId, page_url: change.url, body: change.value.body }));
    case "evidence":
      if (!change.value) return check(await sb.from("evidence").delete().eq("page_url", change.url));
      return check(
        await sb.from("evidence").upsert({
          user_id: userId,
          page_url: change.url,
          passed: change.value.passed,
          summary: change.value.summary,
          output: change.value.output,
          recorded_at: change.value.recordedAt,
        }),
      );
    case "activity":
      return check(
        await sb
          .from("activity")
          .upsert(
            { user_id: userId, kind: change.value.kind, page_url: change.value.url, title: change.value.title.slice(0, 300), at: change.value.at },
            { onConflict: "user_id,kind,page_url,at", ignoreDuplicates: true },
          ),
      );
  }
}
