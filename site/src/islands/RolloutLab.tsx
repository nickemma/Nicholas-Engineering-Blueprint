// "Roll out a bad release": a Deployment's rolling update (src/sim/rollout.ts),
// drawn as users → Service → Pods, with traffic moving on the links that
// serve it.
import { useState } from "react";
import { createRollout, deploy, isComplete, isStalled, rollBack, step, type Bug, type Pod, type Rollout } from "../sim/rollout.ts";
import { Chart, Check, Diagram, Pill, Seg, SimCard, useTicker, type Box, type Link } from "./kit.tsx";

const pct = (value: number) => `${Math.round(value * 100)}%`;
const POD_W = 150;
const POD_H = 50;

export default function RolloutLab() {
  const [maxSurge, setSurge] = useState(1);
  const [maxUnavailable, setUnavailable] = useState(0);
  const [bug, setBug] = useState<Bug>("errors");
  const [deepProbe, setDeep] = useState(false);
  const valid = maxSurge + maxUnavailable > 0;
  const fresh = (options = { maxSurge, maxUnavailable, bug, deepProbe }) => createRollout({ desired: 4, ...options });
  const [rollout, setRollout] = useState<Rollout>(() => fresh());
  const [running, setRunning] = useState(false);
  const [, render] = useState(0);

  const advance = () => {
    step(rollout);
    if (isComplete(rollout) || isStalled(rollout) || rollout.tick > 120) setRunning(false);
    render((n) => n + 1);
  };
  useTicker(running, 700, advance);

  // Changing a setting starts again with version 1 serving.
  const change = (patch: Partial<{ maxSurge: number; maxUnavailable: number; bug: Bug; deepProbe: boolean }>) => {
    const next = { maxSurge, maxUnavailable, bug, deepProbe, ...patch };
    setSurge(next.maxSurge);
    setUnavailable(next.maxUnavailable);
    setBug(next.bug);
    setDeep(next.deepProbe);
    setRunning(false);
    if (next.maxSurge + next.maxUnavailable > 0) setRollout(fresh(next));
  };
  const start = () => {
    const next = fresh();
    deploy(next);
    setRollout(next);
    setRunning(true);
  };
  const back = () => {
    rollBack(rollout);
    setRunning(true);
    render((n) => n + 1);
  };
  const reset = () => {
    setRunning(false);
    setRollout(fresh());
  };

  const done = isComplete(rollout);
  const stalled = isStalled(rollout);
  const latest = rollout.history.at(-1)!;
  const worst = Math.min(...rollout.history.map((sample) => sample.served));
  const servesErrors = (pod: Pod) => pod.version === 2 && bug === "errors" && pod.phase === "ready";
  const badReady = rollout.pods.filter(servesErrors).length;

  const status = rollout.tick === 0
    ? { label: "Version 1 serving", tone: "ok" as const }
    : stalled
      ? { label: "Stalled", tone: "bad" as const }
      : done
        ? { label: latest.errorRate > 0 ? "Finished, failing" : `On version ${rollout.target}`, tone: latest.errorRate > 0 ? ("bad" as const) : ("ok" as const) }
        : { label: rollout.target === 2 ? "Rolling out" : "Rolling back", tone: "warn" as const };

  const story = rollout.tick === 0
    ? "Four Pods run version 1. Deploy version 2 and watch Kubernetes replace them, a few at a time."
    : stalled
      ? "Version 2's Pods never became ready, so the rollout stopped with version 1 still serving. Kubernetes reports it (ProgressDeadlineExceeded) and stops there: rolling back is your decision."
      : badReady > 0
        ? `${badReady} version 2 ${badReady === 1 ? "Pod passes" : "Pods pass"} the readiness check and ${badReady === 1 ? "serves" : "serve"} errors: ${pct(latest.errorRate)} of requests fail. The check only asks whether the port answers.`
        : done
          ? `Finished: every Pod runs version ${rollout.target}, and users were never served less than ${pct(worst)} of normal traffic.`
          : `Rolling to version ${rollout.target}: ${latest.ready} of ${rollout.desired} Pods are ready and serving.`;

  // Users → Service → one box per Pod, in a column.
  const pods = rollout.pods;
  const top = -((pods.length - 1) * (POD_H + 14)) / 2;
  const boxes: Box[] = [
    { id: "users", x: -250, y: 0, w: 120, h: 56 },
    { id: "svc", x: -40, y: 0, w: 140, h: 64 },
    ...pods.map((pod, i) => ({ id: `p${pod.id}`, x: 200, y: top + i * (POD_H + 14), w: POD_W, h: POD_H })),
  ];
  const links: Link[] = [
    { id: "u-s", from: "users", to: "svc", tone: latest.errorRate > 0 ? "bad" : "flow", moving: true },
    ...pods.map((pod) => ({
      id: `s-${pod.id}`,
      from: "svc",
      to: `p${pod.id}`,
      tone: pod.phase !== "ready" ? ("idle" as const) : servesErrors(pod) ? ("bad" as const) : ("flow" as const),
      moving: pod.phase === "ready",
    })),
  ];
  const renderBox = (id: string) => {
    if (id === "users") return <div className={`sk-box${latest.errorRate > 0 ? " bad" : ""}`}><strong>Users</strong><small>{pct(latest.served)} served well</small></div>;
    if (id === "svc") return <div className="sk-box solid"><strong>Service</strong><small>sends to ready Pods</small></div>;
    const pod = pods.find((p) => `p${p.id}` === id);
    if (!pod) return null;
    const kind = pod.phase === "starting" ? "ghost" : pod.phase === "failing" ? "bad" : servesErrors(pod) ? "bad" : pod.version === 2 ? "primary" : "solid";
    const what = pod.phase === "starting" ? "starting" : pod.phase === "failing" ? (bug === "crash" ? "crash-looping" : "not ready") : servesErrors(pod) ? "ready, failing requests" : "ready";
    return <div className={`sk-box ${kind}`}><strong>Pod · v{pod.version}</strong><small>{what}</small></div>;
  };

  return (
    <SimCard
      title="Roll out a bad release"
      sub="Interactive lab · A Deployment with four replicas"
      status={status}
      stats={[
        ["Serving now", `${latest.ready} of ${rollout.desired}`],
        ["Requests failing", pct(latest.errorRate)],
        ["Worst moment", `${pct(worst)} served`],
      ]}
      actions={
        <>
          <Pill kind="solid" disabled={!valid || (rollout.target === 2 && !done && !stalled)} onClick={start}>Deploy version 2</Pill>
          <Pill disabled={rollout.tick === 0 || rollout.target === 1} onClick={back}>Roll back</Pill>
          <Pill kind="ghost" onClick={reset}>Reset</Pill>
        </>
      }
      story={story}
      note="Educational model of a Deployment's rolling update, one step a second. Real rollouts add probes' timing, surge limits per ReplicaSet and the controller's own delays."
      more={
        <>
          <div className="rc-row">
            <Seg legend="What's wrong with version 2" value={bug} options={[{ value: "none", label: "Nothing" }, { value: "crash", label: "Crashes" }, { value: "errors", label: "Fails requests" }]} onChange={(value) => change({ bug: value })} />
          </div>
          <div className="rc-row">
            <Seg legend="maxSurge" value={maxSurge} options={[0, 1, 2].map((v) => ({ value: v, label: String(v) }))} onChange={(value) => change({ maxSurge: value })} />
            <Seg legend="maxUnavailable" value={maxUnavailable} options={[0, 1, 2].map((v) => ({ value: v, label: String(v) }))} onChange={(value) => change({ maxUnavailable: value })} />
          </div>
          {!valid && <p className="rc-hint">Both at 0 means nothing can move, and Kubernetes rejects it.</p>}
          <Check checked={deepProbe} onChange={(value) => change({ deepProbe: value })}>Readiness checks what clients need, not just that the port answers</Check>
          <div className="rc-row">
            <Pill disabled={rollout.tick === 0} onClick={() => setRunning(!running)}>{running ? "Pause" : "Run"}</Pill>
            <Pill disabled={running || rollout.tick === 0} onClick={advance}>Step 1 s</Pill>
          </div>
          {rollout.history.length > 1 && (
            <Chart
              label="The share of normal traffic answered well, second by second."
              xs={rollout.history.map((s) => s.tick)}
              series={[{ name: "Served well", tone: 1, values: rollout.history.map((s) => s.served) }]}
              xLabel="Seconds"
              yLabel="Served well"
              yMax={1}
              yTicks={[0, 0.5, 1]}
              formatX={(x) => `${Math.round(x)} s`}
              formatY={pct}
              height={200}
            />
          )}
        </>
      }
    >
      <Diagram label="Users send traffic to a Service, which sends it to the ready Pods." boxes={boxes} links={links} render={renderBox} height={Math.max(300, pods.length * 64 + 40)} />
    </SimCard>
  );
}
