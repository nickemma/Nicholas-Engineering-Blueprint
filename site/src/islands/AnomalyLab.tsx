// "Catch the incident": three detectors on twelve hours of latency, scored
// against incidents injected on a known schedule (src/sim/anomaly.ts). The
// drawing shows the detector against each incident and its false alarms.
import { useMemo, useState } from "react";
import { INCIDENTS, MINUTES, WARM_UP, alarms, evaluate, scores, signal, type Detector } from "../sim/anomaly.ts";
import { Chart, Diagram, Pill, Range, SimCard, type Box, type Link } from "./kit.tsx";

const pct = (value: number) => `${Math.round(value * 100)}%`;
const XS = Array.from({ length: MINUTES }, (_, t) => t);
const DETECTORS: { value: Detector; label: string; sub: string }[] = [
  { value: "threshold", label: "Mean and SD", sub: "how many standard deviations from the mean" },
  { value: "mad", label: "Median and MAD", sub: "the same, with statistics spikes can't drag" },
  { value: "ewma", label: "EWMA", sub: "distance from a moving average that keeps learning" },
];

export default function AnomalyLab() {
  const [detector, setDetector] = useState<Detector>("threshold");
  const [threshold, setThreshold] = useState(5);
  const [need, setNeed] = useState(2);
  const [seed, setSeed] = useState(3);
  const values = useMemo(() => signal(seed), [seed]);
  const scored = useMemo(() => scores(values, detector), [values, detector]);
  const found = useMemo(() => alarms(scored, threshold, need), [scored, threshold, need]);
  const score = useMemo(() => evaluate(found, INCIDENTS), [found]);
  const perIncident = INCIDENTS.map((incident) => {
    const first = found.find((alarm) => alarm.from < incident.start + incident.minutes && alarm.to > incident.start);
    return { incident, delay: first ? Math.max(first.from, incident.start) - incident.start : null };
  });
  const chosen = DETECTORS.find((d) => d.value === detector)!;
  const missed = perIncident.filter((p) => p.delay === null);

  const status = score.found === INCIDENTS.length && score.falseAlarms === 0
    ? { label: "All found, no noise", tone: "ok" as const }
    : score.found === 0
      ? { label: "Blind", tone: "bad" as const }
      : { label: `${score.found} of ${INCIDENTS.length} found`, tone: "warn" as const };
  const story = missed.length === 0 && score.falseAlarms === 0
    ? `${chosen.label} caught all three incidents with no false alarms on this day. Try another day before you trust it.`
    : missed.length > 0
      ? `${chosen.label} missed ${missed.map((m) => m.incident.name.toLowerCase()).join(" and ")}${score.falseAlarms > 0 ? `, and raised ${score.falseAlarms} false ${score.falseAlarms === 1 ? "alarm" : "alarms"}` : ""}. Lower the threshold and count the cost in noise.`
      : `${chosen.label} found every incident, at the price of ${score.falseAlarms} false ${score.falseAlarms === 1 ? "alarm" : "alarms"}: each one is someone woken for nothing.`;

  const boxes: Box[] = [
    { id: "det", x: -250, y: 0, w: 170, h: 64 },
    ...perIncident.map((_, i) => ({ id: `i${i}`, x: 40, y: (i - 1.5) * 62, w: 230, h: 50 })),
    { id: "noise", x: 40, y: 1.5 * 62, w: 230, h: 50 },
  ];
  const links: Link[] = [
    ...perIncident.map((p, i) => ({ id: `d-${i}`, from: "det", to: `i${i}`, tone: p.delay === null ? ("idle" as const) : ("ok" as const), moving: p.delay !== null })),
    { id: "d-n", from: "det", to: "noise", tone: score.falseAlarms > 0 ? "bad" : "idle", moving: score.falseAlarms > 0 },
  ];
  const renderBox = (id: string) => {
    if (id === "det") return <div className="sk-box primary"><strong>{chosen.label}</strong><small>score above {threshold.toFixed(1)}, {need} min in a row</small></div>;
    if (id === "noise") return <div className={`sk-box ${score.falseAlarms > 0 ? "bad" : "ghost"}`}><strong>False alarms</strong><small>{score.falseAlarms === 0 ? "none" : `${score.falseAlarms} outside any incident`}</small></div>;
    const p = perIncident[Number(id.slice(1))];
    return (
      <div className={`sk-box ${p.delay === null ? "ghost" : "good"}`}>
        <strong>{p.incident.name}, {p.incident.minutes} min</strong>
        <small>{p.delay === null ? "missed" : `found after ${p.delay} min`}</small>
      </div>
    );
  };

  return (
    <SimCard
      title="Catch the incident"
      sub={`Interactive lab · ${chosen.label}: ${chosen.sub}`}
      status={status}
      stats={[
        ["Incidents found", `${score.found} of ${INCIDENTS.length}`],
        ["False alarms", score.falseAlarms],
        ["Mean time to detect", score.meanDetect === null ? "n/a" : `${score.meanDetect.toFixed(0)} min`],
      ]}
      actions={
        <>
          {DETECTORS.map((d) => (
            <Pill key={d.value} kind={detector === d.value ? "solid" : "outline"} onClick={() => setDetector(d.value)}>{d.label}</Pill>
          ))}
          <Pill kind="ghost" onClick={() => setSeed(seed + 1)}>Another day</Pill>
        </>
      }
      story={story}
      note="Simulated latency with injected incidents, so the right answers are known. Real signals have more shapes of normal, and incidents nobody labelled."
      more={
        <>
          <Range label="Alarm above a score of" value={threshold} min={1.5} max={12} step={0.5} show={threshold.toFixed(1)} onChange={setThreshold} />
          <Range label="For this many minutes in a row" value={need} min={1} max={6} step={1} show={String(need)} onChange={setNeed} />
          <p className="rc-hint">Precision: {found.length === 0 ? "no alarms" : pct(score.precision)} of alarms were real. Incident time under alarm: {pct(score.covered)}. The first {WARM_UP} minutes are the quiet warm-up that teaches each detector what normal looks like.</p>
        </>
      }
    >
      <Diagram label="The detector against each injected incident, and its false alarms." boxes={boxes} links={links} render={renderBox} height={290} />
      <Chart
        label="Latency over twelve hours, with incidents and alarms marked."
        xs={XS}
        series={[{ name: "Latency", tone: 1, values }]}
        xLabel="Minutes"
        yLabel="Latency, ms"
        yMax={240}
        yTicks={[0, 80, 160, 240]}
        formatX={(x) => `${Math.round(x)} min`}
        formatY={(y) => `${Math.round(y)}`}
        bands={[
          ...INCIDENTS.map((incident) => ({ from: incident.start, to: incident.start + incident.minutes, kind: "incident" as const })),
          ...found.map((alarm) => ({ ...alarm, kind: "alarm" as const })),
        ]}
        height={230}
      />
    </SimCard>
  );
}
