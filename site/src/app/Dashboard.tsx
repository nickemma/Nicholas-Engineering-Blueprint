// "Your learning dashboard" (The Blueprint Learning Dashboard mockup).
import type { ClientCatalog } from "../lib/catalog.ts";
import { activeDays, localDay, toggleBookmark, weekOf, type LearnerState } from "../lib/learner.ts";
import { AREA_ICONS } from "../lib/icons.ts";
import { modulesProgress, moduleProgress, moduleTime, nextStep, upNext, type Status } from "../lib/progress.ts";
import { useCatalog } from "./catalog.ts";
import { displayName, useAccount, useHydrated, useLearner } from "./hooks.ts";
import { Icon } from "./Icon.tsx";
import { Bar, Failed, Loading, Ring } from "./states.tsx";

const STATUS_LABEL: Record<Status, string> = { done: "Completed", "in-progress": "In progress", "not-started": "Not started" };

export function Greeting() {
  const account = useAccount();
  const name = displayName(account);
  return (
    <p>
      {name ? <>Welcome back, <strong>{name.split(" ")[0]}</strong>. </> : "Welcome. "}
      Continue your learning and build real systems step by step.
    </p>
  );
}

export default function Dashboard() {
  const state = useLearner();
  const hydrated = useHydrated();
  const { catalog, error, retry } = useCatalog();
  if (error) return <Failed retry={retry} />;
  if (!catalog || !hydrated) return <Loading label="Loading your dashboard…" />;

  return (
    <div className="dash">
      <div className="split">
        <div className="stack">
          {!state.onboarding.done && (
            <div className="notice">
              <Icon name="compass" />
              <p>Tell us your goal and experience, and the dashboard will point you at the right starting module. <a href="/welcome/">Set up your learning path</a></p>
            </div>
          )}
          <ContinueCard catalog={catalog} state={state} />
          <PathCards catalog={catalog} state={state} />
        </div>
        <div className="stack">
          <WeekCard state={state} />
          <UpNext catalog={catalog} state={state} />
        </div>
      </div>
      <TrackCards catalog={catalog} state={state} />
    </div>
  );
}

function ContinueCard({ catalog, state }: { catalog: ClientCatalog; state: LearnerState }) {
  const next = nextStep(catalog, state);
  if (!next) {
    return (
      <section className="hero-card" aria-labelledby="continue">
        <p className="eyebrow">Route complete</p>
        <h2 id="continue">You've finished every module on your route.</h2>
        <p>Pick another track, take a deep dive, or keep practising for interviews.</p>
        <div className="hero-actions"><a className="btn primary" href="/library/">Browse the library</a></div>
      </section>
    );
  }
  const module = next.module;
  const progress = moduleProgress(module, state);
  const fresh = Object.keys(state.progress).length === 0 && !state.last;
  const saved = Boolean(state.bookmarks[next.url]);
  return (
    <section className="hero-card continue" aria-labelledby="continue">
      <p className="eyebrow">{fresh ? "Start learning" : "Continue learning"}</p>
      <h2 id="continue">{module.stage === "The core" ? `Core ${module.number}` : module.stage} · {module.name}</h2>
      <p className="hero-lesson">{next.title}</p>
      <p className="hero-meta">
        {next.lessonNumber ? `Lesson ${next.lessonNumber} of ${next.lessonTotal}` : next.step ? "After the lessons" : module.lessons.length ? "Before you start" : "Guide"}
        {moduleTime(module) && <> · {moduleTime(module)} for the module</>}
      </p>
      <div className="meter hero-meter">
        <Bar percent={progress.percent} label={`${module.title} progress`} />
        <b>{progress.percent}%</b>
      </div>
      <div className="hero-actions">
        <a className="btn primary" href={next.url}><Icon name="play" size={16} />{fresh ? "Start learning" : "Continue learning"}</a>
        <button type="button" className="btn ghost" aria-pressed={saved} onClick={() => toggleBookmark(next.url, next.title)}>
          <Icon name="bookmark" size={16} />{saved ? "Saved" : "Save for later"}
        </button>
        {fresh && <a className="btn ghost" href="/1-foundations/test-out/">Already code? Take the test-out</a>}
      </div>
      <svg className="hero-art" width="170" height="120" viewBox="0 0 170 120" aria-hidden="true">
        <rect x="18" y="8" width="150" height="104" rx="12" fill="#151a2c" stroke="#4b4fa0" />
        <rect x="18" y="8" width="150" height="20" rx="12" fill="#1f2540" />
        <circle cx="34" cy="18" r="3.5" fill="#f87171" /><circle cx="46" cy="18" r="3.5" fill="#fbbf24" /><circle cx="58" cy="18" r="3.5" fill="#4ade80" />
        <text x="38" y="72" fill="#e4e7f2" fontFamily="JetBrains Mono, monospace" fontSize="22" fontWeight="700">~ $</text>
        <rect x="92" y="54" width="10" height="24" rx="2" fill="#e4e7f2"><animate attributeName="opacity" values="1;0;1" dur="1.2s" repeatCount="indefinite" /></rect>
      </svg>
    </section>
  );
}

function PathCards({ catalog, state }: { catalog: ClientCatalog; state: LearnerState }) {
  const stage = (name: string) => catalog.stages.find((s) => s.name === name);
  const track = catalog.tracks.find((t) => t.id === state.onboarding.track);
  const cards = [
    { n: "01", icon: "terminal" as const, title: "Foundations", text: "Go, Python, Linux, and networking from the beginning.", ids: stage("Foundations")?.modules ?? [], url: "/path/#foundations" },
    { n: "02", icon: "workflow" as const, title: "Switchyard core", text: `Build and test Switchyard, a Go control plane running a Rust data plane (${stage("The core")?.modules.length ?? 8} modules).`, ids: stage("The core")?.modules ?? [], url: "/path/#the-core" },
    track
      ? { n: "03", icon: AREA_ICONS[track.id], title: track.title, text: `Your track, with the shared units it needs (${track.weeks}).`, ids: [...track.needs, ...track.modules], url: `/path/#${track.id}` }
      : { n: "03", icon: "layers" as const, title: "Specialize", text: "Go deeper in one of six tracks, from AI infrastructure to security.", ids: [], url: "/path/#tracks" },
  ];
  return (
    <section aria-labelledby="your-path">
      <div className="section-head">
        <div>
          <h2 id="your-path">Your learning path</h2>
          <p>A focused, hands-on path from strong foundations to specialized systems.</p>
        </div>
      </div>
      <ol className="path-cards">
        {cards.map((card, i) => {
          const p = modulesProgress(card.ids, catalog, state);
          const label = card.ids.length === 0 ? "Choose a track" : p.status === "not-started" && i > 0 && modulesProgress(cards[i - 1].ids, catalog, state).status !== "not-started" ? "Up next" : STATUS_LABEL[p.status];
          return (
            <li key={card.n} data-status={p.status} className={p.status === "in-progress" ? "current" : undefined}>
              <a href={card.url}>
                <span className="path-num">{card.n}</span>
                <Icon name={card.icon} size={22} className="path-icon" />
                <strong>{card.title}</strong>
                <span className={`badge ${p.status === "done" ? "ok" : p.status === "in-progress" ? "progress" : ""}`}>{label}</span>
                <span className="path-text">{card.text}</span>
                {card.ids.length > 0 && p.status !== "not-started" && (
                  <span className="meter"><Bar percent={p.percent} /><b>{p.percent}%</b></span>
                )}
              </a>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function TrackCards({ catalog, state }: { catalog: ClientCatalog; state: LearnerState }) {
  return (
    <section aria-labelledby="tracks">
      <div className="section-head">
        <div>
          <h2 id="tracks">Specialization tracks</h2>
          <p>Choose a track to go deeper and build real, production-grade systems.</p>
        </div>
      </div>
      <div className="grid three">
        {catalog.tracks.map((track) => {
          const capstones = catalog.capstones.filter((c) => c.track === track.title);
          const chosen = state.onboarding.track === track.id;
          return (
            <a key={track.id} className="tile" href={track.url}>
              <span className="tile-icon"><Icon name={AREA_ICONS[track.id]} /></span>
              <span className="tile-arrow"><Icon name="arrow-right" size={16} /></span>
              <h3>{track.title}</h3>
              <p>{capstones.length > 1 ? `Capstone, your choice of ${capstones.length}: ${capstones.map((c) => c.title).join(" · ")}` : capstones[0] ? `Capstone: ${capstones[0].title}. Benchmarked for: ${capstones[0].benchmarked}.` : ""}</p>
              <span className="tile-foot">
                <span><Icon name="clock" size={14} />{track.weeks}</span>
                {chosen && <span className="badge progress">Your track</span>}
              </span>
            </a>
          );
        })}
      </div>
    </section>
  );
}

function WeekCard({ state }: { state: LearnerState }) {
  const days = weekOf();
  const active = activeDays(state.activity);
  const count = days.filter((d) => active.has(localDay(d))).length;
  const format = (d: Date) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const today = localDay(new Date());
  return (
    <section className="card" aria-labelledby="week">
      <div className="card-head">
        <h2 id="week">Your weekly progress</h2>
        <span className="muted small">{format(days[0])} – {format(days[6])}</span>
      </div>
      <div className="week">
        <div>
          <p className="week-count"><b>{count} / 7</b><span>days you studied this week</span></p>
          <ol className="week-days">
            {days.map((d) => {
              const on = active.has(localDay(d));
              const label = d.toLocaleDateString(undefined, { weekday: "short" });
              return (
                <li key={d.toISOString()} className={`${on ? "on" : ""} ${localDay(d) === today ? "today" : ""}`} title={`${label}: ${on ? "studied" : "no activity"}`}>
                  {on && <Icon name="check" size={14} />}
                  <span className="sr-only">{label}: {on ? "studied" : "no activity"}</span>
                </li>
              );
            })}
          </ol>
        </div>
        <Ring percent={Math.round((count / 7) * 100)} label={`${count} of 7 days`} />
      </div>
    </section>
  );
}

function UpNext({ catalog, state }: { catalog: ClientCatalog; state: LearnerState }) {
  const items = upNext(catalog, state, nextStep(catalog, state), 3);
  return (
    <section className="card" aria-labelledby="up-next">
      <div className="card-head"><h2 id="up-next" className="with-icon"><Icon name="calendar" />Up next</h2></div>
      {items.length === 0 ? (
        <p className="muted">Nothing left on your route. Pick a deep dive from the library.</p>
      ) : (
        <ul className="rows">
          {items.map((item, i) => (
            <li key={item.url}>
              <a className={`row ${i === 0 ? "current" : ""}`} href={item.url}>
                <span className="row-icon"><Icon name={i === 0 ? "play" : "circle"} size={16} /></span>
                <span className="row-body">
                  <strong>{item.title}</strong>
                  <span>{item.module}{item.time ? ` · ${item.time}` : ""}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      <p className="card-foot"><a className="link" href="/path/">View full learning path <Icon name="arrow-right" size={16} /></a></p>
    </section>
  );
}
