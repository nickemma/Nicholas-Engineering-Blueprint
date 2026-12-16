// "When a model drifts": a model of y = 2x, live data that moves away from
// its training data, and what PSI, KS and the error each notice
// (src/sim/drift.ts). The drawing is where each signal comes from.
import { useMemo, useState } from "react";
import { ks, meanError, psi, reference, sample, sharesOf, verdict, type Reference } from "../sim/drift.ts";
import { Bars, Diagram, Pill, Range, SimCard, type Box, type Link } from "./kit.tsx";

const SEED = 2;
const pct = (value: number) => `${Math.round(value * 100)}%`;
const first = () => ({ reference: reference(sample(1, 0, 1)), slope: 2, version: 1 });

export default function DriftLab() {
  const [mean, setMean] = useState(0);
  const [spread, setSpread] = useState(1);
  const [liveSlope, setLiveSlope] = useState(2);
  const [model, setModel] = useState<{ reference: Reference; slope: number; version: number }>(first);

  const live = useMemo(() => sample(SEED, mean, spread), [mean, spread]);
  const shares = useMemo(() => sharesOf(model.reference.edges, live), [model, live]);
  const value = psi(model.reference.shares, shares);
  const distance = useMemo(() => ks(model.reference.sorted, live), [model, live]);
  const state = verdict(value);
  const error = meanError(live, model.slope, liveSlope);
  const hurt = error > 0.05;
  const retrain = () => setModel({ reference: reference(live), slope: liveSlope, version: model.version + 1 });
  const reset = () => {
    setMean(0);
    setSpread(1);
    setLiveSlope(2);
    setModel(first());
  };

  const status = { stable: { label: "PSI stable", tone: "ok" as const }, moderate: { label: "PSI moderate", tone: "warn" as const }, major: { label: "PSI major", tone: "bad" as const } }[state];
  const story = state !== "stable" && !hurt
    ? `PSI says the inputs moved (${value.toFixed(2)}, ${state}), but the error is still ${error.toFixed(2)}: this model's rule holds outside its training range. Drift is a reason to look, not proof of damage.`
    : state === "stable" && hurt
      ? `PSI is calm (${value.toFixed(2)}) and the error is ${error.toFixed(2)}. The inputs look the same, and the world's answer changed: concept drift. Only labels can show it, and they often arrive late.`
      : state !== "stable" && hurt
        ? `Both alarms: the inputs moved (PSI ${value.toFixed(2)}) and the answers are wrong (error ${error.toFixed(2)}). Retraining resets the reference, so check the new data is right first.`
        : `Live data looks like the training data (PSI ${value.toFixed(2)}), and model version ${model.version} is right. Move the inputs, or change what's true.`;

  const boxes: Box[] = [
    { id: "train", x: -260, y: -60, w: 170, h: 56 },
    { id: "live", x: -260, y: 60, w: 170, h: 56 },
    { id: "model", x: 0, y: 60, w: 170, h: 64 },
    { id: "psi", x: 0, y: -60, w: 170, h: 56 },
    { id: "labels", x: 260, y: -60, w: 170, h: 56 },
    { id: "error", x: 260, y: 60, w: 170, h: 56 },
  ];
  const links: Link[] = [
    { id: "t-p", from: "train", to: "psi", tone: "idle" },
    { id: "l-p", from: "live", to: "psi", tone: state === "stable" ? "flow" : "bad", moving: true },
    { id: "l-m", from: "live", to: "model", tone: "flow", moving: true },
    { id: "m-e", from: "model", to: "error", tone: hurt ? "bad" : "flow", moving: true },
    { id: "lb-e", from: "labels", to: "error", tone: "idle" },
  ];
  const renderBox = (id: string) => {
    switch (id) {
      case "train": return <div className="sk-box"><strong>Training data</strong><small>the reference: x around 0</small></div>;
      case "live": return <div className={`sk-box ${state === "stable" ? "" : "warn"}`}><strong>Live inputs</strong><small>shift {mean.toFixed(1)}, spread ×{spread.toFixed(1)}</small></div>;
      case "model": return <div className="sk-box primary"><strong>Model v{model.version}</strong><small>predicts y = {model.slope.toFixed(1)}x</small></div>;
      case "psi": return <div className={`sk-box ${state === "stable" ? "good" : state === "moderate" ? "warn" : "bad"}`}><strong>PSI {value.toFixed(3)}</strong><small>{state}: compares inputs only</small></div>;
      case "labels": return <div className="sk-box ghost"><strong>Labels, later</strong><small>what's true now: y = {liveSlope.toFixed(1)}x</small></div>;
      default: return <div className={`sk-box ${hurt ? "bad" : "good"}`}><strong>Error {error.toFixed(2)}</strong><small>needs the labels</small></div>;
    }
  };

  return (
    <SimCard
      title="When a model drifts"
      sub={`Interactive lab · Model version ${model.version}, trained on y = ${model.slope.toFixed(1)}x`}
      status={status}
      controls={
        <>
          <Range label="Live inputs shift by" value={mean} min={-2} max={2} step={0.1} show={mean.toFixed(1)} onChange={setMean} />
          <Range label="What's true now: y =" value={liveSlope} min={0} max={4} step={0.1} show={`${liveSlope.toFixed(1)}x`} onChange={setLiveSlope} />
        </>
      }
      stats={[
        ["PSI", `${value.toFixed(3)}, ${state}`],
        ["Live error", error.toFixed(2)],
      ]}
      actions={
        <>
          <Pill kind="solid" onClick={retrain}>Retrain on live data</Pill>
          <Pill onClick={() => setMean(0.6)}>Shift the inputs</Pill>
          <Pill onClick={() => { setMean(0); setLiveSlope(3); }}>Change the world</Pill>
          <Pill kind="ghost" onClick={reset}>Reset</Pill>
        </>
      }
      story={story}
      note="One simulated feature with a bell curve and a linear model, chosen so each kind of drift shows clearly. PSI, KS and the thresholds match the lesson; real models have many features."
      more={
        <>
          <Range label="Live spread" value={spread} min={0.5} max={2} step={0.1} show={`×${spread.toFixed(1)}`} onChange={setSpread} />
          <p className="rc-hint">KS distance: {distance.toFixed(3)}. By convention a PSI under 0.1 is stable and above 0.25 is major. Retraining makes the live data the new reference, so the score resets, even when the new data is broken.</p>
        </>
      }
    >
      <Diagram label="Training data and live inputs feed PSI; the model's predictions and the labels feed the error." boxes={boxes} links={links} render={renderBox} height={230} />
      <Bars
        label={`Live data across the training data's ten deciles. PSI is ${value.toFixed(3)}, ${state}.`}
        values={shares}
        names={shares.map((_, i) => String(i + 1))}
        reference={0.1}
        yMax={0.5}
        yTicks={[0, 0.25, 0.5]}
        formatY={pct}
        xLabel="Training data's deciles: training put 10% in each"
        describe={(i) => `Decile ${i + 1}: ${pct(shares[i])} of live values, against ${pct(model.reference.shares[i])} in training.`}
      />
    </SimCard>
  );
}
