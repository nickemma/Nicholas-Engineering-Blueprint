// The islands in the app shell: search, the account menu, and the progress card
// at the foot of the sidebar.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { signOut } from "../lib/account.ts";
import { routeProgress } from "../lib/progress.ts";
import { useCatalog } from "./catalog.ts";
import { displayName, initials, useAccount, useHydrated, useLearner } from "./hooks.ts";
import { Icon } from "./Icon.tsx";
import { Bar } from "./states.tsx";

// Search ----------------------------------------------------------------------

interface Entry { t: string; u: string; s: string }
let index: Promise<Entry[]> | undefined;
const loadIndex = () => (index ??= fetch("/search.json").then((r) => r.json()));

export function SearchBox({ placeholder = "Search courses, lessons, or topics…" }: { placeholder?: string }) {
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (event.key === "/" && !/input|textarea|select/i.test(target.tagName) && !target.isContentEditable) {
        event.preventDefault();
        input.current?.focus();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  const results = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    return entries
      .map((entry) => {
        const title = entry.t.toLowerCase();
        const where = entry.s.toLowerCase();
        if (!words.every((w) => title.includes(w) || where.includes(w))) return undefined;
        const score = words.reduce((s, w) => s + (title.startsWith(w) ? 3 : title.includes(w) ? 2 : 0), 0) - entry.u.length / 400;
        return { entry, score };
      })
      .filter((x): x is { entry: Entry; score: number } => Boolean(x))
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map((x) => x.entry);
  }, [query, entries]);

  const go = (entry: Entry | undefined) => {
    if (entry) window.location.href = entry.u;
  };

  return (
    <div className="search" role="search">
      <Icon name="search" size={18} />
      <input
        ref={input}
        type="search"
        placeholder={placeholder}
        aria-label="Search the site"
        role="combobox"
        aria-expanded={open && results.length > 0}
        aria-controls={listId}
        aria-activedescendant={open && results[active] ? `${listId}-${active}` : undefined}
        value={query}
        onFocus={() => {
          setOpen(true);
          loadIndex().then(setEntries).catch(() => setEntries([]));
        }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") setActive((a) => Math.min(a + 1, results.length - 1));
          else if (event.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
          else if (event.key === "Enter") go(results[active]);
          else if (event.key === "Escape") setOpen(false);
          else return;
          event.preventDefault();
        }}
      />
      <kbd aria-hidden="true">/</kbd>
      {open && query.trim() && (
        <ul className="search-results" id={listId} role="listbox">
          {results.length === 0 && <li className="search-empty">No pages match “{query.trim()}”.</li>}
          {results.map((entry, i) => (
            <li key={entry.u} id={`${listId}-${i}`} role="option" aria-selected={i === active}>
              <a href={entry.u} onMouseEnter={() => setActive(i)}>
                <strong>{entry.t}</strong>
                {entry.s && <span>{entry.s}</span>}
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Account menu ----------------------------------------------------------------------

export function AccountMenu() {
  const status = useAccount();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !box.current?.contains(event.target as Node)) setOpen(false);
    };
    addEventListener("mousedown", close);
    addEventListener("keydown", close);
    return () => {
      removeEventListener("mousedown", close);
      removeEventListener("keydown", close);
    };
  }, [open]);

  if (status.kind === "loading") return <span className="avatar is-loading" aria-hidden="true" />;
  if (status.kind !== "signed-in") {
    return <a className="btn primary small" href="/sign-in/">Sign in</a>;
  }
  const name = displayName(status);
  return (
    <div className="account" ref={box}>
      <button type="button" className="account-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="avatar">{initials(name)}</span>
        <Icon name="chevron-down" size={16} />
        <span className="sr-only">Account menu</span>
      </button>
      {open && (
        <div className="menu" role="menu">
          <p className="menu-who"><strong>{name}</strong><span>{status.user.email}</span></p>
          <a role="menuitem" href="/progress/"><Icon name="chart" size={16} />My progress</a>
          <a role="menuitem" href="/settings/"><Icon name="settings" size={16} />Settings</a>
          <button role="menuitem" type="button" onClick={() => signOut().then(() => (window.location.href = "/"))}>
            <Icon name="logout" size={16} />Sign out
          </button>
        </div>
      )}
    </div>
  );
}

// The landing page's top-right corner: "Log in" and "Get started" for
// visitors (UI Mockup), the dashboard and the account menu once signed in.
export function LandingActions() {
  const status = useAccount();
  if (status.kind === "signed-in") {
    return (
      <>
        <a className="btn primary small" href="/dashboard/">Go to dashboard</a>
        <AccountMenu />
      </>
    );
  }
  return (
    <>
      {status.kind !== "unconfigured" && <a className="land-login" href="/sign-in/">Log in</a>}
      <a className="btn primary small" href="/welcome/">Get started</a>
    </>
  );
}

// Sidebar progress card ----------------------------------------------------------------

export function SideProgress() {
  const state = useLearner();
  const hydrated = useHydrated();
  const { catalog } = useCatalog();
  if (!hydrated || !catalog) {
    return (
      <div className="side-card" aria-hidden="true">
        <p className="side-card-head"><strong>Overall progress</strong></p>
        <Bar percent={0} />
        <p className="side-card-foot">&nbsp;</p>
      </div>
    );
  }
  const route = routeProgress(catalog, state);
  return (
    <a className="side-card" href="/progress/">
      <p className="side-card-head"><strong>Overall progress</strong><span>{route.percent}%</span></p>
      <Bar percent={route.percent} label="Overall progress" />
      <p className="side-card-foot">{route.modulesDone} of {route.modules} modules completed</p>
    </a>
  );
}
