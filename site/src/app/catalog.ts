// The curriculum outline in the browser, fetched once (src/pages/catalog.json.ts).
import { useEffect, useState } from "react";
import type { ClientCatalog } from "../lib/catalog.ts";

let pending: Promise<ClientCatalog> | undefined;

export function loadCatalog(): Promise<ClientCatalog> {
  pending ??= fetch("/catalog.json").then((response) => {
    if (!response.ok) throw new Error(`catalog.json: ${response.status}`);
    return response.json();
  });
  pending.catch(() => (pending = undefined));
  return pending;
}

export function useCatalog(): { catalog?: ClientCatalog; error?: string; retry: () => void } {
  const [catalog, setCatalog] = useState<ClientCatalog>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    loadCatalog()
      .then((value) => live && (setCatalog(value), setError(undefined)))
      .catch((reason) => live && setError(String(reason)));
    return () => {
      live = false;
    };
  }, [attempt]);
  return { catalog, error, retry: () => setAttempt((n) => n + 1) };
}
