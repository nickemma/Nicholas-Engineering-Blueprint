// React access to the learner's state and account. The server render sees an
// empty state (no browser storage at build time); the real state arrives on
// hydration, so pages render their empty shape first and fill in.
import { useEffect, useState, useSyncExternalStore } from "react";
import { getStatus, startAccounts, subscribeStatus, type AccountStatus } from "../lib/account.ts";
import { emptyState, getState, subscribe, type LearnerState } from "../lib/learner.ts";

const serverState = emptyState();

export function useLearner(): LearnerState {
  return useSyncExternalStore(subscribe, getState, () => serverState);
}

const serverStatus: AccountStatus = { kind: "loading" };

export function useAccount(): AccountStatus {
  useEffect(() => {
    void startAccounts();
  }, []);
  return useSyncExternalStore(subscribeStatus, getStatus, () => serverStatus);
}

// True after the first client render: lets a page show a skeleton instead of
// "0 of 32" for the moment before the browser's state is read.
export function useHydrated(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return ready;
}

export function displayName(status: AccountStatus): string | undefined {
  if (status.kind !== "signed-in") return undefined;
  const meta = status.user.user_metadata ?? {};
  return (meta.name || meta.full_name || meta.user_name || status.user.email?.split("@")[0]) as string | undefined;
}

export function initials(name: string | undefined): string {
  if (!name) return "?";
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts.at(-1)![0] : "")).toUpperCase() || "?";
}
