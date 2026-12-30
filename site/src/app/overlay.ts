// Fills the learner's progress into pages that are otherwise static (the
// library, the learning path, module pages, Projects), so those pages stay
// plain HTML that search engines and readers without JavaScript can use.
//
//   data-steps='["/a/","/b/"]'   an element whose progress is those pages;
//     inside it: [data-percent] gets "40%", [data-count] "2 of 5",
//     [data-bar] its width, [data-status-label] "In progress" (or its own
//     value once done, e.g. data-status-label="Reached"); the element
//     gets data-status="done|in-progress|not-started".
//   data-bookmark="Title"           a button that bookmarks this page.
//   data-complete="Title"           a "Mark as complete" button for pages
//     with no checklist (exercises, self-checks, guides).
//   data-continue='["/a/","/b/"]'  a link that goes to the first of those
//     pages not done, and says "Continue" once one is done.
import { getState, isComplete, recordStudy, setComplete, subscribe, toggleBookmark } from "../lib/learner.ts";

const LABELS = { done: "Completed", "in-progress": "In progress", "not-started": "Not started" } as const;

function paint() {
  const state = getState();
  for (const el of document.querySelectorAll<HTMLElement>("[data-steps]")) {
    let steps: string[] = [];
    try {
      steps = JSON.parse(el.dataset.steps ?? "[]");
    } catch {
      continue;
    }
    const done = steps.filter((url) => state.progress[url]?.complete).length;
    const started = steps.some((url) => state.progress[url]?.checks.length || state.progress[url]?.complete) || steps.some((url) => state.last?.url === url);
    const percent = steps.length ? Math.round((done / steps.length) * 100) : 0;
    const status = steps.length > 0 && done === steps.length ? "done" : done > 0 || started ? "in-progress" : "not-started";
    el.dataset.status = status;
    // Only the parts that belong to this element, not to a nested one (a
    // stage holds modules that have their own progress).
    const own = (selector: string) =>
      [...el.querySelectorAll<HTMLElement>(selector)].filter((n) => n.closest("[data-steps]") === el);
    for (const n of own(".dot-status, .badge.status, [data-bar], [data-percent], [data-count], [data-status-label]")) n.dataset.status = status;
    own("[data-percent]").forEach((n) => (n.textContent = `${percent}%`));
    own("[data-count]").forEach((n) => (n.textContent = `${done} of ${steps.length}`));
    own("[data-bar]").forEach((n) => {
      n.style.width = `${percent}%`;
      n.parentElement?.setAttribute("aria-valuenow", String(percent));
    });
    own("[data-status-label]").forEach((n) => {
      n.textContent = status === "done" && n.dataset.statusLabel ? n.dataset.statusLabel : LABELS[status];
    });
  }
  const here = location.pathname;
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-bookmark]")) {
    const on = Boolean(state.bookmarks[here]);
    button.setAttribute("aria-pressed", String(on));
    const label = button.querySelector("span");
    if (label) label.textContent = on ? "Saved" : button.dataset.label ?? "Save for later";
  }
  for (const link of document.querySelectorAll<HTMLAnchorElement>("[data-continue]")) {
    let steps: string[] = [];
    try {
      steps = JSON.parse(link.dataset.continue ?? "[]");
    } catch {
      continue;
    }
    link.dataset.start ??= link.getAttribute("href") ?? "";
    const label = link.querySelector("span");
    if (label) label.dataset.start ??= label.textContent ?? "";
    const done = steps.filter((url) => state.progress[url]?.complete).length;
    const next = steps.find((url) => !state.progress[url]?.complete);
    link.href = done > 0 && next ? next : link.dataset.start;
    if (label) label.textContent = done > 0 && next ? "Continue" : label.dataset.start!;
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-complete]")) {
    const done = isComplete(here);
    button.setAttribute("aria-pressed", String(done));
    const label = button.querySelector("span");
    if (label) label.textContent = done ? "Completed" : "Mark as complete";
  }
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  const bookmark = target.closest<HTMLButtonElement>("[data-bookmark]");
  if (bookmark) toggleBookmark(location.pathname, bookmark.dataset.bookmark || document.title);
  const complete = target.closest<HTMLButtonElement>("[data-complete]");
  if (complete) setComplete(location.pathname, complete.dataset.complete || document.title, !isComplete(location.pathname));
});

subscribe(paint);
paint();

// Exercises, gates and guides count as studying too. Lessons record their own visit.
const study = document.querySelector<HTMLElement>("[data-study]");
if (study) recordStudy(location.pathname.replace(/\/?$/, "/"), study.dataset.study!);
