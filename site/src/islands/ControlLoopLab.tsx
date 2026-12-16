// "The control loop": a controller keeps the Pod count at the desired number,
// and a scheduler places Pods on nodes (src/sim/controlloop.ts). The drawing
// is the controller watching three nodes; select a Pod to kill it.
import { useRef, useState } from "react";
import {
  CAPACITY,
  createCluster,
  drain,
  killPod,
  serving,
  setController,
  setDesired,
  setNodeUp,
  step,
  uncordon,
  type Cluster,
} from "../sim/controlloop.ts";
import { Diagram, Pill, Range, SimCard, useTicker, type Box, type Link } from "./kit.tsx";

const NODE_W = 210;
const NODE_H = 118;

export default function ControlLoopLab() {
  const cluster = useRef<Cluster>(createCluster(6));
  const [, render] = useState(0);
  const [running, setRunning] = useState(true);
  const act = (action: (current: Cluster) => void) => {
    action(cluster.current);
    render((n) => n + 1);
  };
  useTicker(running, 800, () => act(step));

  const state = cluster.current;
  const pending = state.pods.filter((pod) => pod.phase === "pending");
  const live = serving(state);
  const second = state.nodes[1];
  const firstRunning = state.pods.find((pod) => pod.phase === "running" && state.nodes.find((n) => n.name === pod.node)?.up);
  const tone = !state.controllerOn ? "bad" : live === state.desired ? "ok" : "warn";
  const status = { label: !state.controllerOn ? "Controller stopped" : live === state.desired ? "Converged" : "Reconciling", tone } as const;
  const raw = state.log[0]?.replace(/^\d+ s: /, "");
  const latest = raw && raw[0].toUpperCase() + raw.slice(1);
  const story = !state.controllerOn
    ? `The controller is stopped, so nothing reacts: ${live} of ${state.desired} Pods are serving, and that's how it stays until it runs again.`
    : pending.length > 0
      ? `${pending.length} ${pending.length === 1 ? "Pod is" : "Pods are"} Pending: every node that can take one is full (${CAPACITY} each). The controller made them; the scheduler has nowhere to put them.`
      : live === state.desired
        ? `${live} of ${state.desired} Pods are serving. Each pass, the controller compares what it wants with what it sees, and here they match.`
        : `${latest ?? "Reconciling"}. The controller doesn't remember what happened; each pass it counts what's there and fixes the difference.`;

  const boxes: Box[] = [
    { id: "ctl", x: 0, y: -150, w: 220, h: 60 },
    ...state.nodes.map((node, i) => ({ id: node.name, x: (i - 1) * (NODE_W + 34), y: 30, w: NODE_W, h: NODE_H })),
    ...(pending.length > 0 ? [{ id: "pending", x: 0, y: 160, w: 300, h: 48 }] : []),
  ];
  const links: Link[] = state.nodes.map((node) => ({
    id: `c-${node.name}`,
    from: "ctl",
    to: node.name,
    tone: !state.controllerOn ? "idle" : !node.up ? "bad" : "flow",
    moving: state.controllerOn && running && node.up,
  }));
  const renderBox = (id: string) => {
    if (id === "ctl") {
      return (
        <div className={`sk-box ${state.controllerOn ? "primary" : "ghost"}`}>
          <strong>Controller</strong>
          <small>{state.controllerOn ? `wants ${state.desired} · sees ${live}` : "stopped"}</small>
        </div>
      );
    }
    if (id === "pending") {
      return (
        <div className="sk-box warn">
          <div className="sk-chips">{pending.map((pod) => <span key={pod.id} className="sk-chip pending">{pod.id}</span>)}</div>
          <small>Pending: no node has room</small>
        </div>
      );
    }
    const node = state.nodes.find((n) => n.name === id);
    if (!node) return null;
    const pods = state.pods.filter((pod) => pod.node === node.name);
    const what = !node.up ? "down" : node.cordoned ? "cordoned" : "ready";
    return (
      <div className={`sk-box ${!node.up ? "bad" : node.cordoned ? "warn" : ""}`}>
        <strong>{node.name}</strong>
        <small>{what} · {pods.length} of {CAPACITY}</small>
        <div className="sk-chips">
          {pods.map((pod) => (
            <button
              key={pod.id}
              type="button"
              className={`sk-chip nodrag ${node.up ? pod.phase : "lost"}`}
              aria-label={`Kill Pod ${pod.id}, ${node.up ? pod.phase : "on a node that's down"}`}
              onClick={() => act((current) => killPod(current, pod.id))}
            >
              {pod.id}
            </button>
          ))}
        </div>
      </div>
    );
  };

  return (
    <SimCard
      title="The control loop"
      sub="Interactive lab · A controller and three nodes"
      status={status}
      stats={[
        ["Desired Pods", state.desired],
        ["Serving", live],
      ]}
      actions={
        <>
          <Pill kind="solid" disabled={!firstRunning} onClick={() => firstRunning && act((current) => killPod(current, firstRunning.id))}>Kill a Pod</Pill>
          <Pill fault pressed={!second.up} onClick={() => act((current) => setNodeUp(current, second.name, !second.up))}>{second.up ? `Take ${second.name} down` : `Bring ${second.name} back`}</Pill>
          <Pill fault pressed={!state.controllerOn} onClick={() => act((current) => setController(current, !current.controllerOn))}>{state.controllerOn ? "Stop the controller" : "Start the controller"}</Pill>
          <Pill kind="ghost" onClick={() => { cluster.current = createCluster(6); render((n) => n + 1); }}>Reset</Pill>
        </>
      }
      story={story}
      note="Educational model of a ReplicaSet controller and a scheduler. Real controllers watch the API server and act in milliseconds; here one step is a second so you can follow it."
      more={
        <>
          <p className="rc-hint">Select a Pod in the drawing to kill it. A node that's down keeps its Pods listed as unknown until the grace period ends.</p>
          <Range label="Desired Pods" value={state.desired} min={0} max={15} step={1} show={String(state.desired)} onChange={(value) => act((current) => setDesired(current, value))} />
          <div className="rc-row">
            {state.nodes.map((node) => (
              <Pill key={node.name} pressed={node.cordoned} onClick={() => act((current) => (node.cordoned ? uncordon(current, node.name) : drain(current, node.name)))}>
                {node.cordoned ? `Uncordon ${node.name}` : `Drain ${node.name}`}
              </Pill>
            ))}
          </div>
          <div className="rc-row">
            <Pill onClick={() => setRunning(!running)}>{running ? "Pause" : "Run"}</Pill>
            <Pill disabled={running} onClick={() => act(step)}>Step 1 s</Pill>
          </div>
          <div className="rc-events">
            <h4>What happened</h4>
            <ol>
              {state.log.slice(0, 14).map((line, i) => {
                const [, at, text] = line.match(/^(\d+ s): (.*)$/) ?? [, "", line];
                return <li key={`${line}-${i}`} className="info"><span>{at}</span>{text}</li>;
              })}
              {state.log.length === 0 && <li className="info"><span>0 s</span>Six Pods running, spread across three nodes.</li>}
            </ol>
          </div>
        </>
      }
    >
      <Diagram label="A controller above three nodes, each holding Pods." boxes={boxes} links={links} render={renderBox} height={pending.length > 0 ? 380 : 320} />
    </SimCard>
  );
}
