// Onboarding: goal → experience → track → done (UI Mockup and Showcase-2,
// "Let's set up your learning path"). The answers choose the learner's route
// (src/lib/progress.ts, routeFor) and the dashboard's first step. Saved in
// this browser, and in the account when signed in.
import { useState } from "react";
import { getState, setOnboarding, type Onboarding } from "../lib/learner.ts";
import { useHydrated } from "./hooks.ts";
import { Icon } from "./Icon.tsx";
import type { IconName } from "../lib/icons.ts";

interface TrackOption { id: string; title: string; weeks: string }

const GOALS: { id: string; title: string; text: string; icon: IconName }[] = [
  { id: "systems", title: "Become a systems engineer", text: "Build real infrastructure: control planes, data planes, distributed systems.", icon: "workflow" },
  { id: "fundamentals", title: "Strengthen my fundamentals", text: "Fill gaps in Linux, networking, Go, Python and Rust.", icon: "layers" },
  { id: "interviews", title: "Prepare for engineering interviews", text: "DSA, system design and rehearsal, with your own projects as evidence.", icon: "briefcase" },
  { id: "ai", title: "Explore AI infrastructure", text: "Serving, scaling and securing models in production.", icon: "cpu" },
];

const LEVELS: { id: NonNullable<Onboarding["level"]>; title: string; text: string; icon: IconName }[] = [
  { id: "new", title: "I'm new to programming", text: "Start with Foundations: Go, Python, Linux and networking from the beginning.", icon: "rocket" },
  { id: "codes", title: "I already code", text: "Take the test-out, and start at the core if you pass.", icon: "terminal" },
  { id: "experienced", title: "I'm an experienced engineer", text: "Start at the core, and use each module's gate to decide when to move on.", icon: "award" },
];

const STEPS = ["Goal", "Experience", "Track", "Done"];

interface Props { tracks: TrackOption[]; capstones: Record<string, string[]> }

// The page is built without anybody's answers. Start from the same empty form,
// and take the saved answers once the browser's state can be read.
export default function Welcome(props: Props) {
  const hydrated = useHydrated();
  return <Questions key={hydrated ? "saved" : "empty"} saved={hydrated ? getState().onboarding : { goals: [] }} {...props} />;
}

const oneOf = (titles: string[]) => (titles.length > 1 ? `Capstone, your choice of ${titles.length}: ${titles.join(" · ")}` : `Capstone: ${titles[0]}`);

function Questions({ tracks, capstones, saved }: Props & { saved: Onboarding }) {
  const [step, setStep] = useState(0);
  const [goals, setGoals] = useState<string[]>(saved.goals ?? []);
  const [level, setLevel] = useState<Onboarding["level"]>(saved.level);
  const [track, setTrack] = useState<string | undefined>(saved.track);

  const finish = () => {
    setOnboarding({ goals, level, track, done: true });
    setStep(3);
  };
  const start = level === "new" || !level
    ? { url: "/1-foundations/01-set-up-your-machine/", label: "Start Foundations 01: Set up your machine" }
    : level === "codes"
      ? { url: "/1-foundations/test-out/", label: "Take the test-out" }
      : { url: "/2-core/01-go-runtime-and-reliable-services/", label: "Start Core 01" };

  return (
    <div className="auth-card onboarding">
      <ol className="onboard-steps" aria-label="Steps">
        {STEPS.map((label, i) => (
          <li key={label} className={i < step ? "done" : i === step ? "current" : ""} aria-current={i === step ? "step" : undefined}>
            <span>{i < step ? <Icon name="check" size={14} /> : i + 1}</span>{label}
          </li>
        ))}
      </ol>

      {step === 0 && (
        <section>
          <h1>What's your goal?</h1>
          <p className="muted">Choose one or more. It helps us point you at the right place to start.</p>
          <div className="choices" role="group" aria-label="Goals">
            {GOALS.map((g) => {
              const on = goals.includes(g.id);
              return (
                <button key={g.id} type="button" className="choice" aria-pressed={on} onClick={() => setGoals(on ? goals.filter((x) => x !== g.id) : [...goals, g.id])}>
                  <span className="choice-icon"><Icon name={g.icon} /></span>
                  <span className="choice-body"><strong>{g.title}</strong><span>{g.text}</span></span>
                  <span className="choice-box">{on && <Icon name="check" size={14} />}</span>
                </button>
              );
            })}
          </div>
          <div className="onboard-foot">
            <a href="/dashboard/" onClick={() => setOnboarding({ done: true })}>Skip for now</a>
            <button type="button" className="btn primary" onClick={() => setStep(1)}>Continue <Icon name="arrow-right" size={16} /></button>
          </div>
        </section>
      )}

      {step === 1 && (
        <section>
          <h1>How much have you programmed?</h1>
          <p className="muted">Foundations is for beginners. If you already code, the test-out checks you can skip it.</p>
          <div className="choices" role="radiogroup" aria-label="Experience">
            {LEVELS.map((l) => (
              <button key={l.id} type="button" role="radio" className="choice" aria-checked={level === l.id} aria-pressed={level === l.id} onClick={() => setLevel(l.id)}>
                <span className="choice-icon"><Icon name={l.icon} /></span>
                <span className="choice-body"><strong>{l.title}</strong><span>{l.text}</span></span>
                <span className="choice-box round">{level === l.id && <Icon name="check" size={14} />}</span>
              </button>
            ))}
          </div>
          <div className="onboard-foot">
            <button type="button" className="btn ghost" onClick={() => setStep(0)}><Icon name="arrow-left" size={16} />Back</button>
            <button type="button" className="btn primary" disabled={!level} onClick={() => setStep(2)}>Continue <Icon name="arrow-right" size={16} /></button>
          </div>
        </section>
      )}

      {step === 2 && (
        <section>
          <h1>Which track interests you?</h1>
          <p className="muted">Everyone takes the core first. The weeks below are for the track alone, at 12–15 hours a week: Foundations and the core come before it. You can change this later in Settings.</p>
          <div className="choices" role="radiogroup" aria-label="Track">
            {tracks.map((t) => (
              <button key={t.id} type="button" role="radio" className="choice" aria-checked={track === t.id} aria-pressed={track === t.id} onClick={() => setTrack(t.id)}>
                <span className="choice-icon"><Icon name={t.id === "ai-infrastructure" ? "cpu" : t.id === "ml-systems" ? "activity" : t.id === "data-infrastructure" ? "chart" : t.id === "storage-engines" ? "database" : t.id === "security" ? "shield" : "cloud"} /></span>
                <span className="choice-body"><strong>{t.title}</strong><span>{t.weeks.replace(/ with units$/, ", shared units included")}. {oneOf(capstones[t.title])}</span></span>
                <span className="choice-box round">{track === t.id && <Icon name="check" size={14} />}</span>
              </button>
            ))}
            <button type="button" role="radio" className="choice" aria-checked={track === "undecided"} aria-pressed={track === "undecided"} onClick={() => setTrack("undecided")}>
              <span className="choice-icon"><Icon name="compass" /></span>
              <span className="choice-body"><strong>Decide later</strong><span>The core comes first either way.</span></span>
              <span className="choice-box round">{track === "undecided" && <Icon name="check" size={14} />}</span>
            </button>
          </div>
          <div className="onboard-foot">
            <button type="button" className="btn ghost" onClick={() => setStep(1)}><Icon name="arrow-left" size={16} />Back</button>
            <button type="button" className="btn primary" disabled={!track} onClick={finish}>Finish <Icon name="arrow-right" size={16} /></button>
          </div>
        </section>
      )}

      {step === 3 && (
        <section className="center" data-done>
          <span className="auth-done"><Icon name="circle-check" size={40} /></span>
          <h1>Your path is set</h1>
          <p className="muted">We'll use this to pick your next step on the dashboard. Change it any time in Settings.</p>
          <div className="onboard-done">
            <a className="btn primary" href={start.url}><Icon name="play" size={16} />{start.label}</a>
            <a className="btn" href="/dashboard/">Go to your dashboard</a>
          </div>
        </section>
      )}
    </div>
  );
}
