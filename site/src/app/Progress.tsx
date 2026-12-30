// "My Progress" (Progress & Settings Dashboard-6, left half). Counts only
//: lessons and modules done, days active, milestones from
// JOURNEY.md, gates with recorded evidence. The streak tile shows only if the
// learner switched streaks on in Settings.
import type { ClientCatalog } from "../lib/catalog.ts";
import { AREA_ICONS } from "../lib/icons.ts";
import { activeDays, streak, toggleBookmark, type LearnerState, type Activity } from "../lib/learner.ts";
import { lessonsDone, milestoneReached, moduleProgress, modulesProgress, relativeTime, routeFor, routeProgress } from "../lib/progress.ts";
import { useCatalog } from "./catalog.ts";
import { useHydrated, useLearner } from "./hooks.ts";
import { Icon } from "./Icon.tsx";
import { Bar, Empty, Failed, Loading } from "./states.tsx";
import type { IconName } from "../lib/icons.ts";

const ACTIVITY: Record<string, { icon: IconName; verb: string }> = {
  completed: { icon: "circle-check", verb: "Completed" },
  started: { icon: "play", verb: "Started" },
  reopened: { icon: "refresh", verb: "Reopened" },
  bookmarked: { icon: "bookmark", verb: "Saved" },
  evidence: { icon: "shield", verb: "Recorded a passing gate:" },
};

export default function Progress() {
  const state = useLearner();
  const hydrated = useHydrated();
  const { catalog, error, retry } = useCatalog();
  if (error) return <Failed retry={retry} />;
  if (!catalog || !hydrated) return <Loading label="Loading your progress…" />;
  return (
    <div className="stack">
      <Stats catalog={catalog} state={state} />
      <div className="grid two">
        <Curriculum catalog={catalog} state={state} />
        <Areas catalog={catalog} state={state} />
      </div>
      <div className="grid two">
        <Milestones catalog={catalog} state={state} />
        <Overall catalog={catalog} state={state} />
      </div>
      <div className="grid two">
        <Recent state={state} />
        <Bookmarks state={state} />
      </div>
    </div>
  );
}

function Stats({ catalog, state }: { catalog: ClientCatalog; state: LearnerState }) {
  const route = routeProgress(catalog, state);
  const days = activeDays(state.activity).size;
  const tiles: { icon: IconName; value: string; label: string }[] = [
    ...(state.preferences.showStreak ? [{ icon: "flame" as const, value: `${streak(state.activity)} days`, label: "Learning streak" }] : []),
    { icon: "book", value: String(lessonsDone(state)), label: "Lessons completed" },
    { icon: "layers", value: `${route.modulesDone} of ${route.modules}`, label: "Modules on your route" },
    { icon: "calendar", value: String(days), label: days === 1 ? "Day of study" : "Days of study" },
    ...(state.preferences.showStreak ? [] : [{ icon: "bookmark" as const, value: String(Object.keys(state.bookmarks).length), label: "Saved pages" }]),
  ];
  return (
    <div className="grid four">
      {tiles.map((t) => (
        <div className="stat" key={t.label}>
          <span className="tile-icon"><Icon name={t.icon} size={24} /></span>
          <div><b>{t.value}</b><span>{t.label}</span></div>
        </div>
      ))}
    </div>
  );
}

function Curriculum({ catalog, state }: { catalog: ClientCatalog; state: LearnerState }) {
  const route = routeProgress(catalog, state);
  const track = catalog.tracks.find((t) => t.id === state.onboarding.track);
  const byName = (name: string) => catalog.stages.find((s) => s.name === name)?.modules ?? [];
  const stages = [
    { label: "Foundations", ids: byName("Foundations") },
    { label: "Switchyard core", ids: byName("The core") },
    { label: "Shared units", ids: track ? track.needs : byName("Shared units") },
    { label: track ? track.title : "Your track", ids: track ? track.modules : [] },
  ];
  return (
    <section className="card" aria-labelledby="cur">
      <div className="card-head">
        <div><h2 id="cur">Curriculum progress</h2><p>Your route from the foundations to your track.</p></div>
        <a className="link" href="/path/">View learning path <Icon name="arrow-right" size={16} /></a>
      </div>
      <div className="meter big-meter"><Bar percent={route.percent} label="Route progress" /><b>{route.percent}%</b></div>
      <ol className="stepper">
        {stages.map((s) => {
          const p = modulesProgress(s.ids, catalog, state);
          return (
            <li key={s.label} data-status={s.ids.length ? p.status : "not-started"}>
              <span className="dot-status" data-status={s.ids.length ? p.status : "not-started"}><Icon name={s.ids.length ? "check" : "lock"} size={14} /></span>
              <strong>{s.label}</strong>
              <span className={`badge ${p.status === "done" ? "ok" : p.status === "in-progress" ? "progress" : ""}`}>{s.ids.length ? `${p.percent}%` : "Choose a track"}</span>
            </li>
          );
        })}
      </ol>
      {!track && <p className="card-foot small muted">Choose a track in <a href="/welcome/">your learning goals</a> to add it to your route.</p>}
    </section>
  );
}

function Areas({ catalog, state }: { catalog: ClientCatalog; state: LearnerState }) {
  const groups: { id: string; label: string; ids: string[] }[] = [
    { id: "foundations", label: "Foundations", ids: catalog.stages.find((s) => s.name === "Foundations")?.modules ?? [] },
    { id: "core", label: "Core", ids: catalog.stages.find((s) => s.name === "The core")?.modules ?? [] },
    { id: "shared-units", label: "Shared units", ids: catalog.stages.find((s) => s.name === "Shared units")?.modules ?? [] },
    ...catalog.tracks.map((t) => ({ id: t.id, label: t.title, ids: t.modules })),
    { id: "dsa", label: "DSA", ids: catalog.practice.dsa },
    { id: "system-design", label: "System design", ids: catalog.practice.design },
    { id: "math", label: "Maths", ids: catalog.practice.math },
  ];
  return (
    <section className="card" aria-labelledby="areas">
      <div className="card-head"><div><h2 id="areas">Progress by area</h2><p>Share of each area's steps you've marked done.</p></div></div>
      <ul className="area-bars">
        {groups.map((g) => {
          const p = modulesProgress(g.ids, catalog, state);
          return (
            <li key={g.id}>
              <Icon name={AREA_ICONS[g.id] ?? "layers"} size={18} />
              <span>{g.label}</span>
              <Bar percent={p.percent} label={g.label} />
              <b>{p.percent}%</b>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Milestones({ catalog, state }: { catalog: ClientCatalog; state: LearnerState }) {
  const gates = Object.entries(state.evidence).filter(([, e]) => e.passed);
  return (
    <section className="card" aria-labelledby="ms">
      <div className="card-head"><div><h2 id="ms">Milestones</h2><p>The points where you have enough to show for a role family.</p></div></div>
      <ul className="milestones">
        {catalog.milestones.map((m) => {
          const reached = milestoneReached(m, catalog, state);
          return (
            <li key={m.after} className={reached ? "reached" : ""}>
              <span className="ms-badge"><Icon name={reached ? "award" : "flag"} size={22} /></span>
              <div>
                <strong>After {m.after}</strong>
                <span>{m.roles}</span>
              </div>
              <span className={`badge ${reached ? "ok" : ""}`}>{reached ? "Reached" : `About week ${m.week}`}</span>
            </li>
          );
        })}
      </ul>
      <p className="card-foot small muted">
        {gates.length > 0 ? `${gates.length} gate${gates.length === 1 ? "" : "s"} passed with recorded evidence.` : "Gates count once you record a passing run on the gate page."}
      </p>
    </section>
  );
}

function Overall({ catalog, state }: { catalog: ClientCatalog; state: LearnerState }) {
  const ids = routeFor(catalog, state);
  const count = (n: number) => `${n} module${n === 1 ? "" : "s"}`;
  const statuses = ids.map((id) => moduleProgress(catalog.modules[id], state).status);
  const done = statuses.filter((s) => s === "done").length;
  const doing = statuses.filter((s) => s === "in-progress").length;
  const rest = ids.length - done - doing;
  const total = Math.max(ids.length, 1);
  const r = 42;
  const c = 2 * Math.PI * r;
  const arcs = [
    { n: done, cls: "done" },
    { n: doing, cls: "doing" },
  ];
  let offset = 0;
  return (
    <section className="card" aria-labelledby="ov">
      <div className="card-head"><div><h2 id="ov">Overall progress</h2><p>Modules on your route.</p></div></div>
      <div className="donut-wrap">
        <span className="ring donut" style={{ width: 150, height: 150 }} role="img" aria-label={`${done} done, ${doing} in progress, ${rest} not started`}>
          <svg viewBox="0 0 100 100" width="150" height="150" aria-hidden="true">
            <circle cx="50" cy="50" r={r} className="ring-track" />
            {arcs.map((a) => {
              const len = (a.n / total) * c;
              const el = <circle key={a.cls} cx="50" cy="50" r={r} className={`ring-fill ${a.cls}`} strokeDasharray={`${len} ${c - len}`} strokeDashoffset={-offset} />;
              offset += len;
              return el;
            })}
          </svg>
          <b>{Math.round((done / total) * 100)}%</b>
        </span>
        <ul className="donut-key">
          <li><i className="k-done" />Completed<b>{count(done)}</b></li>
          <li><i className="k-doing" />In progress<b>{count(doing)}</b></li>
          <li><i className="k-rest" />Not started<b>{count(rest)}</b></li>
        </ul>
      </div>
    </section>
  );
}

function Recent({ state }: { state: LearnerState }) {
  const items = state.activity.slice(0, 7);
  // "Started" a second time is going on with it on another day.
  const again = (a: Activity) => a.kind === "started" && state.activity.some((b) => b.url === a.url && b.at < a.at);
  return (
    <section className="card" aria-labelledby="recent">
      <div className="card-head"><div><h2 id="recent">Recent activity</h2><p>Your latest learning activity.</p></div></div>
      {items.length === 0 ? (
        <Empty icon="activity" title="No activity yet" action={<a className="btn primary small" href="/dashboard/">Start learning</a>}>
          <p>Open a lesson and tick its steps; what you do shows up here.</p>
        </Empty>
      ) : (
        <ul className="activity">
          {items.map((a) => (
            <li key={`${a.kind}${a.url}${a.at}`} className={a.kind}>
              <span className="act-icon"><Icon name={ACTIVITY[a.kind]?.icon ?? "circle"} size={16} /></span>
              <div>
                <a href={a.url}>{again(a) ? "Continued" : (ACTIVITY[a.kind]?.verb ?? a.kind)} “{a.title}”</a>
                <span>{relativeTime(a.at)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Bookmarks({ state }: { state: LearnerState }) {
  const items = Object.entries(state.bookmarks).sort((a, b) => (a[1].createdAt < b[1].createdAt ? 1 : -1));
  return (
    <section className="card" aria-labelledby="bm">
      <div className="card-head"><div><h2 id="bm">Bookmarks</h2><p>Pages you saved for later.</p></div></div>
      {items.length === 0 ? (
        <Empty icon="bookmark" title="No saved pages yet">
          <p>Use “Save for later” on any lesson or guide.</p>
        </Empty>
      ) : (
        <ul className="rows">
          {items.map(([url, b]) => (
            <li key={url} className="row">
              <span className="row-icon"><Icon name="book-marked" size={16} /></span>
              <a className="row-body" href={url}><strong>{b.title}</strong><span>{url.split("/").filter(Boolean).slice(0, 2).join(" › ")}</span></a>
              <button type="button" className="icon-btn" aria-label={`Remove ${b.title} from bookmarks`} onClick={() => toggleBookmark(url, b.title)}>
                <Icon name="x" size={16} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
