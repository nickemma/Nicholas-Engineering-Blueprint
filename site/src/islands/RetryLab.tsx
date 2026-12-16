// "The retry storm": clients calling a dependency that is slow from 15 s to
// 35 s (src/sim/retrystorm.ts). The run is exact; the drawing replays it,
// second by second, beside the chart.
import { useEffect, useMemo, useState } from "react";
import { run, type Policy } from "../sim/retrystorm.ts";
import { Chart, Diagram, Pill, Range, SimCard, prefersLessMotion, useTicker, type Box, type Link } from "./kit.tsx";

const pct = (value: number) => `${Math.round(value * 100)}%`;
const INCIDENT = { from: 15, to: 35 };
const POLICIES: { value: Policy; label: string; sub: string }[] = [
  { value: "none", label: "Give up", sub: "no retries" },
  { value: "immediate", label: "Retry at once", sub: "up to 3 retries, straight away" },
  { value: "backoff", label: "Backoff and jitter", sub: "retries wait longer each time, at random" },
  { value: "breaker", label: "Plus a circuit breaker", sub: "backoff, and stop calling while it's failing" },
];

export default function RetryLab() {
  const [policy, setPolicy] = useState<Policy>("immediate");
  const [load, setLoad] = useState(0.8);
  const [slowdown, setSlowdown] = useState(0.4);
  const result = useMemo(() => run({ policy, load, slowdown }), [policy, load, slowdown]);
  const rows = result.seconds;
  const last = rows.length - 1;
  const [at, setAt] = useState(last);
  const [playing, setPlaying] = useState(false);
  useTicker(playing, 110, () => setAt((t) => (t >= last ? (setPlaying(false), last) : t + 1)));
  const replay = () => {
    if (prefersLessMotion()) return setAt(last);
    setAt(0);
    setPlaying(true);
  };
  useEffect(() => replay(), [policy, load, slowdown]);

  const now = rows[Math.min(at, last)];
  const wasted = rows.reduce((sum, row) => sum + row.wasted, 0);
  const worked = rows.reduce((sum, row) => sum + row.wasted + row.goodput, 0);
  const peak = Math.max(...rows.map((row) => row.offered));
  const yMax = Math.max(1.5, Math.ceil(peak * 2) / 2);
  const inIncident = now.t >= INCIDENT.from && now.t < INCIDENT.to;
  const capacity = inIncident ? slowdown : 1;
  const overloaded = now.offered > capacity + 0.02;
  const chosen = POLICIES.find((p) => p.value === policy)!;

  const recovered = result.recoveredAt;
  const status = recovered === null ? { label: "Never recovers", tone: "bad" as const } : recovered > 5 ? { label: `Recovers ${recovered} s late`, tone: "warn" as const } : { label: "Recovers", tone: "ok" as const };
  const story = now.t < INCIDENT.from
    ? `${Math.round(now.t)} s: all healthy. Clients send ${pct(now.offered)} of what the dependency can handle.`
    : inIncident
      ? `${Math.round(now.t)} s: the dependency is slow and handles ${pct(slowdown)} of normal. Clients send ${pct(now.offered)}${now.breakerOpen ? ", and the breaker is open, refusing calls at once" : overloaded ? ": more than it can take, so queues grow and calls time out" : ""}.`
      : recovered !== null && now.t >= INCIDENT.to + recovered
        ? `${Math.round(now.t)} s: back to normal, ${recovered} s after the cause was fixed.`
        : `${Math.round(now.t)} s: the cause was fixed at ${INCIDENT.to} s, but clients still send ${pct(now.offered)}. The dependency is busy with retries for clients who already gave up.`;

  const boxes: Box[] = [
    { id: "clients", x: -230, y: 0, w: 170, h: 70 },
    ...(policy === "breaker" ? [{ id: "breaker", x: 0, y: 0, w: 130, h: 56 }] : []),
    { id: "dep", x: 230, y: 0, w: 190, h: 76 },
  ];
  const links: Link[] = policy === "breaker"
    ? [
        { id: "c-b", from: "clients", to: "breaker", tone: overloaded ? "bad" : "flow", moving: true, label: `${pct(now.offered)} sent` },
        { id: "b-d", from: "breaker", to: "dep", tone: now.breakerOpen ? "idle" : overloaded ? "bad" : "flow", moving: !now.breakerOpen },
      ]
    : [{ id: "c-d", from: "clients", to: "dep", tone: overloaded ? "bad" : "flow", moving: true, label: `${pct(now.offered)} sent` }];
  const renderBox = (id: string) => {
    if (id === "clients") return <div className="sk-box solid"><strong>Clients</strong><small>{pct(load)} of capacity, plus retries</small></div>;
    if (id === "breaker") return <div className={`sk-box ${now.breakerOpen ? "warn" : ""}`}><strong>Breaker</strong><small>{now.breakerOpen ? "open: refusing" : "closed"}</small></div>;
    return (
      <div className={`sk-box ${overloaded ? "bad" : inIncident ? "warn" : "primary"}`}>
        <strong>Dependency</strong>
        <small>{inIncident ? `slow: ${pct(capacity)} of normal` : "healthy"}{now.wasted > 0.02 ? ` · ${pct(now.wasted)} wasted` : ""}</small>
      </div>
    );
  };

  return (
    <SimCard
      title="The retry storm"
      sub={`Interactive lab · ${chosen.label}: ${chosen.sub}`}
      status={status}
      stats={[
        ["Back to normal", recovered === null ? "Never" : `${recovered} s after the fix`],
        ["Peak traffic sent", pct(peak)],
        ["Work wasted", worked === 0 ? "0%" : pct(wasted / worked)],
      ]}
      actions={
        <>
          {POLICIES.map((p) => (
            <Pill key={p.value} kind={policy === p.value ? "solid" : "outline"} onClick={() => setPolicy(p.value)}>{p.label}</Pill>
          ))}
          <Pill kind="ghost" onClick={replay}>Replay</Pill>
        </>
      }
      story={story}
      note="An exact model with no randomness: requests are fractions, and jitter spreads each retry evenly over its window. Real clients add their own timeouts and limits."
      more={
        <>
          <Range label="Normal load, share of capacity" value={load} min={0.3} max={0.95} step={0.05} show={pct(load)} onChange={setLoad} />
          <Range label="Capacity during the incident" value={slowdown} min={0.1} max={0.9} step={0.05} show={pct(slowdown)} onChange={setSlowdown} />
          <p className="rc-hint">Work wasted is work the dependency did for clients who had already timed out and left. Lower the normal load: with the dependency at 40% during the incident, retries still keep it down at a normal load of 50%. Spare capacity doesn't protect you once traffic is multiplied.</p>
        </>
      }
    >
      <Diagram label="Clients send requests to a dependency, through a circuit breaker when one is on." boxes={boxes} links={links} render={renderBox} height={150} />
      <Chart
        label="Traffic sent to the dependency and answers delivered, over 90 seconds, with the slow period marked."
        xs={rows.map((row) => row.t)}
        series={[
          { name: "Answers delivered", tone: 3, values: rows.map((row) => row.goodput) },
          { name: "Traffic sent", tone: 1, values: rows.map((row) => row.offered) },
        ]}
        xLabel="Seconds"
        yLabel="Share of healthy capacity"
        yMax={yMax}
        yTicks={[0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4].filter((tick) => tick <= yMax)}
        formatX={(x) => `${Math.round(x)} s`}
        formatY={pct}
        bands={[{ ...INCIDENT, kind: "incident" }]}
        bandNames={{ incident: "Dependency slow" }}
        marker={now.t}
        height={240}
      />
    </SimCard>
  );
}
