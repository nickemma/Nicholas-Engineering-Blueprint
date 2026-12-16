// "Why queues fall off a cliff": one server, random arrivals, and the
// Pollaczek-Khinchine formula against a seeded simulation (src/sim/queue.ts).
import { useMemo, useState } from "react";
import { meanWait, simulate, type Cv2 } from "../sim/queue.ts";
import { Chart, Pill, Range, Seg, SimCard } from "./kit.tsx";

const SHAPES: { value: Cv2; label: string; note: string }[] = [
  { value: 0, label: "Identical", note: "every job takes exactly the same time" },
  { value: 0.5, label: "Steady", note: "jobs vary a little" },
  { value: 1, label: "Random", note: "exponential job times" },
  { value: 4, label: "Spiky", note: "mostly short jobs, with a few long ones" },
];
const LOADS = Array.from({ length: 18 }, (_, i) => Math.round((0.05 + i * 0.05) * 100) / 100);
const ALL = Array.from({ length: 196 }, (_, i) => Math.round((0.01 + i * 0.005) * 1000) / 1000);
const JOBS = 60_000;
const Y_MAX = 30;
const fmt = (value: number) => (value >= 10 ? value.toFixed(0) : value.toFixed(1));
const pct = (value: number) => `${Math.round(value * 100)}%`;

export default function QueueLab() {
  const [cv2, setCv2] = useState<Cv2>(1);
  const [rho, setRho] = useState(0.7);
  const points = useMemo(() => LOADS.map((load) => simulate(load, cv2, JOBS, 11)), [cv2]);
  const selected = useMemo(() => simulate(rho, cv2, JOBS * 3, 13), [rho, cv2]);
  const predicted = meanWait(rho, cv2);
  const shape = SHAPES.find((s) => s.value === cv2)!;
  // The formula's curve, up to where it leaves the chart.
  const curve = ALL.filter((load) => meanWait(load, cv2) <= Y_MAX);
  const formula = curve.map((load) => meanWait(load, cv2));
  const tone = rho >= 0.9 ? "bad" : rho >= 0.75 ? "warn" : "ok";
  const story =
    rho < 0.6
      ? `At ${pct(rho)} busy, arrivals rarely bunch up, so a job waits about ${fmt(predicted)} job lengths before it starts.`
      : rho < 0.85
        ? `At ${pct(rho)} busy, the wait is ${fmt(predicted)} job lengths and climbing: each extra 5% of load costs more than the last.`
        : `At ${pct(rho)} busy, a job waits ${fmt(predicted)} job lengths on average, and the unlucky 5% wait ${fmt(selected.p95Wait)}. The server isn't much busier; the queue is much longer.`;

  return (
    <SimCard
      title="Why queues fall off a cliff"
      sub={`Interactive lab · One server, ${shape.label.toLowerCase()} jobs`}
      status={{ label: tone === "ok" ? "Comfortable" : tone === "warn" ? "Near the knee" : "Past the knee", tone }}
      controls={<Range label="How busy the server is" value={rho} min={0.1} max={0.95} step={0.01} show={pct(rho)} onChange={setRho} />}
      stats={[
        ["Mean wait, predicted", `${fmt(predicted)} job lengths`],
        ["Mean wait, simulated", `${fmt(selected.meanWait)} job lengths`],
      ]}
      actions={
        <>
          {[0.5, 0.8, 0.95].map((load) => (
            <Pill key={load} kind={Math.abs(rho - load) < 0.005 ? "solid" : "outline"} onClick={() => setRho(load)}>{pct(load)} busy</Pill>
          ))}
          <Pill kind="ghost" onClick={() => { setRho(0.7); setCv2(1); }}>Reset</Pill>
        </>
      }
      story={story}
      note="One server with random (Poisson) arrivals, simulated over tens of thousands of jobs. Use it for the shape of the curve, not as a forecast."
      more={
        <>
          <div className="rc-row">
            <Seg legend="How much jobs vary" value={cv2} options={SHAPES.map(({ value, label }) => ({ value, label }))} onChange={setCv2} />
          </div>
          <p className="rc-hint">{shape.label}: {shape.note}. The formula multiplies the wait by (1 + cv²) / 2, so variety alone can make the same load wait five times longer.</p>
          <p className="rc-hint">Unlucky jobs (95th percentile) at {pct(rho)}: {fmt(selected.p95Wait)} job lengths. Near 100% the dots wander off the line: the queue takes a very long time to settle, so a short load test there flatters the system.</p>
        </>
      }
    >
      <Chart
        label={`Mean wait against load for ${shape.label.toLowerCase()} jobs: low and flat, then rising steeply near full load.`}
        xs={curve}
        xDomain={[0, 1]}
        xTicks={[0, 0.25, 0.5, 0.75, 1]}
        series={[
          { name: "Formula (Pollaczek-Khinchine)", tone: 1, values: formula },
          { name: "Simulated in your browser", tone: 2, values: points.map((p) => p.meanWait), xs: LOADS, dots: true },
        ]}
        xLabel="How busy the server is"
        yLabel="Mean wait, in job lengths"
        yMax={Y_MAX}
        yTicks={[0, 10, 20, 30]}
        formatX={pct}
        formatY={(y) => String(y)}
        marker={rho}
        height={300}
      />
    </SimCard>
  );
}
