// The Raft lab, laid out as the sample in title and status, the
// cluster drawing, two figures, one row of actions, one line saying what is
// happening, and the disclaimer. The extra experiments the lesson's step 4
// needs sit folded under "More experiments".
//
// Drawing: React Flow. Transitions: Motion. Roles: the XState machine inside
// the pure, seeded simulation in src/sim/raft-cluster.ts.
import {
  BaseEdge,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getStraightPath,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { MotionConfig, motion } from "motion/react";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  advance,
  canReach,
  committedWrites,
  createCluster,
  crash,
  currentLeader,
  cutOffLeader,
  heal,
  leaders,
  narrate,
  nameOf,
  restart,
  statusOf,
  write,
  type Cluster,
  type ClusterNode,
  type Message,
} from "../sim/raft-cluster.ts";

const SPEEDS = [
  { label: "Slow", rate: 0.05 },
  { label: "Normal", rate: 0.15 },
  { label: "Fast", rate: 0.5 },
];

const STATUS = {
  operational: { label: "Operational", tone: "ok" },
  electing: { label: "Electing", tone: "warn" },
  "no-quorum": { label: "No quorum", tone: "bad" },
} as const;

const NODE_W = 170;
const NODE_H = 84;
const PAD = 26;

// Node centres in flow coordinates: a triangle for three, a ring for five.
function layout(size: number): { x: number; y: number }[] {
  if (size === 3) {
    return [
      { x: 0, y: -115 },
      { x: -170, y: 115 },
      { x: 170, y: 115 },
    ];
  }
  return Array.from({ length: size }, (_, id) => {
    const angle = (id / size) * 2 * Math.PI - Math.PI / 2;
    return { x: Math.round(250 * Math.cos(angle)), y: Math.round(140 * Math.sin(angle)) };
  });
}

// Fit the cluster into the box, centred, never zoomed in past 1.
function viewportFor(positions: { x: number; y: number }[], width: number, height: number) {
  const xs = positions.map((p) => p.x);
  const ys = positions.map((p) => p.y);
  const left = Math.min(...xs) - NODE_W / 2;
  const right = Math.max(...xs) + NODE_W / 2;
  const top = Math.min(...ys) - NODE_H / 2;
  const bottom = Math.max(...ys) + NODE_H / 2;
  const zoom = Math.min(1, (width - 2 * PAD) / (right - left), (height - 2 * PAD) / (bottom - top));
  return { zoom, x: width / 2 - ((left + right) / 2) * zoom, y: height / 2 - ((top + bottom) / 2) * zoom };
}

const ROLE = { leader: "Leader", candidate: "Candidate", follower: "Follower" } as const;

// Nodes read the live cluster from here. The node objects handed to React
// Flow stay the same between frames: replacing them would throw away React
// Flow's measurements, and it draws no edge between unmeasured nodes.
interface Live {
  state: Cluster;
  details: boolean;
  onToggle: (id: number) => void;
}
const LiveCluster = createContext<Live | null>(null);

function RaftNodeView({ id }: NodeProps<Node>) {
  const live = useContext(LiveCluster)!;
  const { details, onToggle } = live;
  const node: ClusterNode = live.state.nodes[Number(id)];
  const now = live.state.now;
  const state = node.alive ? node.role : "crashed";
  const span = node.deadline - node.startedWaiting;
  const left = Number.isFinite(span) ? Math.max(0, (node.deadline - now) / span) : 0;
  return (
    <motion.div className={`rc-node ${state}`} animate={{ scale: state === "leader" ? 1.03 : 1 }} transition={{ type: "spring", stiffness: 320, damping: 26 }}>
      <Handle type="source" position={Position.Top} className="rc-handle" isConnectable={false} />
      <Handle type="target" position={Position.Top} className="rc-handle" isConnectable={false} />
      <button
        type="button"
        className="rc-node-hit nodrag"
        onClick={() => onToggle(node.id)}
        aria-label={node.alive ? `Node ${nameOf(node.id)}, ${state} in term ${node.term}. Select to crash it.` : `Node ${nameOf(node.id)}, crashed. Select to restart it.`}
      >
        <strong>Node {nameOf(node.id)}</strong>
        <span>{node.alive ? ROLE[node.role] : "Crashed"}</span>
        {details && (
          <span className="rc-node-details">
            term {node.term}
            {node.alive && node.role !== "leader" && <i className="rc-timer"><i style={{ width: `${left * 100}%` }} /></i>}
            {node.log.length > 0 && (
              <i className="rc-log">
                {node.log.slice(-5).map((entry, k) => {
                  const index = node.log.length - Math.min(5, node.log.length) + k + 1;
                  return <i key={index} className={index <= node.commitIndex ? "on" : ""} title={`${entry.value}, term ${entry.term}`}>{entry.term}</i>;
                })}
              </i>
            )}
          </span>
        )}
      </button>
    </motion.div>
  );
}

interface EdgeData extends Record<string, unknown> {
  messages: Message[];
  now: number;
  cut: boolean;
}

// An arrow from a leader (or a candidate) to another node, with the messages
// travelling along it in either direction.
function ArrowView({ id, source, sourceX, sourceY, targetX, targetY, data, markerEnd }: EdgeProps<Edge<EdgeData>>) {
  // Stop the line at the box edges so the arrowhead is visible.
  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  const trim = Math.min(Math.abs((NODE_W / 2 + 6) / (ux || 1e-9)), Math.abs((NODE_H / 2 + 6) / (uy || 1e-9)));
  const [x0, y0, x1, y1] = [sourceX + ux * trim, sourceY + uy * trim, targetX - ux * trim, targetY - uy * trim];
  const [path] = getStraightPath({ sourceX: x0, sourceY: y0, targetX: x1, targetY: y1 });
  const { messages = [], now = 0, cut = false } = data ?? {};
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={cut ? undefined : markerEnd} className={cut ? "rc-arrow cut" : "rc-arrow"} />
      {messages.map((message, i) => {
        const progress = Math.min(1, Math.max(0, (now - message.sentAt) / (message.deliverAt - message.sentAt)));
        const outward = String(message.from) === source;
        const [ax, ay, bx, by] = outward ? [x0, y0, x1, y1] : [x1, y1, x0, y0];
        const kind =
          message.type === "vote-request" ? "vote" :
          message.type === "vote-reply" ? (message.granted ? "granted" : "refused") :
          message.type === "append" ? ((message.entries?.length ?? 0) > 0 ? "entries" : "beat") : "ack";
        return <circle key={i} className={`rc-msg ${kind}`} cx={ax + (bx - ax) * progress} cy={ay + (by - ay) * progress} r={kind === "entries" ? 6 : 4.5} />;
      })}
    </>
  );
}

const nodeTypes = { raft: RaftNodeView };
const edgeTypes = { arrow: ArrowView };
// React Flow's own screen-reader text describes moving and deleting nodes,
// which this drawing doesn't allow. Each node is a button; say that instead.
const ARIA = {
  "node.a11yDescription.default": "Each node is a button: select it to crash the node, or to restart it.",
  "node.a11yDescription.keyboardDisabled": "Each node is a button: select it to crash the node, or to restart it.",
  "edge.a11yDescription.default": "Messages from the leader or a candidate to another node.",
};

export interface RaftClusterProps {
  nodes?: number | string;
  seed?: number | string;
  details?: boolean | string; // start with terms, timers and logs shown on the nodes
}

export default function RaftCluster(props: RaftClusterProps) {
  const seed = Number(props.seed ?? 42);
  const [size, setSize] = useState(Number(props.nodes ?? 3) === 5 ? 5 : 3);
  const cluster = useRef<Cluster>(createCluster({ nodes: size, seed }));
  const [, render] = useState(0);
  const [running, setRunning] = useState(false);
  const [speed, setSpeed] = useState(SPEEDS[1].rate);
  const [sameTimeouts, setSameTimeouts] = useState(false);
  const [details, setDetails] = useState(String(props.details) === "true");

  useEffect(() => {
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) setRunning(true);
  }, []);

  useEffect(() => {
    if (!running) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      advance(cluster.current, cluster.current.now + Math.min(now - last, 100) * speed);
      last = now;
      render((count) => count + 1);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [running, speed]);

  const act = (action: (current: Cluster) => void) => {
    action(cluster.current);
    render((count) => count + 1);
  };
  const reset = (nodes = size, same = sameTimeouts) => {
    cluster.current = createCluster({ nodes, seed, randomised: !same });
    setSize(nodes);
    setSameTimeouts(same);
    render((count) => count + 1);
  };

  const positions = useMemo(() => layout(size), [size]);
  const box = useRef<HTMLDivElement>(null);
  const [boxSize, setBoxSize] = useState({ width: 860, height: 360 });
  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) => setBoxSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  const state = cluster.current;
  const status = STATUS[statusOf(state)];
  const all = leaders(state);
  const leader = currentLeader(state);
  const alive = state.nodes.filter((node) => node.alive).length;
  const crashed = state.size - alive;
  const story = narrate(state);
  const words = ["", "one", "two", "three", "four", "five"];

  const flowNodes: Node[] = useMemo(
    () =>
      positions.map((position, id) => ({
        id: String(id),
        type: "raft",
        position: { x: position.x - NODE_W / 2, y: position.y - NODE_H / 2 },
        data: {},
        draggable: false,
        selectable: false,
        width: NODE_W,
        height: NODE_H,
      })),
    [positions],
  );
  const live: Live = {
    state,
    details,
    onToggle: (id: number) => act((current) => (current.nodes[id].alive ? crash(current, id) : restart(current, id))),
  };

  // Arrows go out from whoever is sending: each leader, or else each candidate.
  const senders = all.length > 0 ? all : state.nodes.filter((node) => node.alive && node.role === "candidate");
  const flowEdges: Edge<EdgeData>[] = senders.flatMap((from) =>
    state.nodes
      .filter((to) => to.id !== from.id)
      .map((to) => ({
        id: `${from.id}-${to.id}`,
        source: String(from.id),
        target: String(to.id),
        type: "arrow",
        selectable: false,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        data: {
          now: state.now,
          cut: !canReach(state, from.id, to.id),
          messages: state.messages.filter((m) => (m.from === from.id && m.to === to.id) || (m.from === to.id && m.to === from.id)),
        },
      })),
  );

  return (
    <MotionConfig reducedMotion="user">
      <section className="rc" aria-label="Raft consensus lab">
        <header className="rc-head">
          <div>
            <h3 className="rc-title">Understanding Raft consensus</h3>
            <p className="rc-sub">Interactive lab · Simplified {words[size]}-node cluster</p>
          </div>
          <span className={`rc-badge ${status.tone}`}>{status.label}</span>
        </header>

        <div className="rc-flow" ref={box}>
          <LiveCluster.Provider value={live}>
          <ReactFlowProvider>
            <ReactFlow
              key={size}
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              viewport={viewportFor(positions, boxSize.width, boxSize.height)}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              panOnDrag={false}
              zoomOnScroll={false}
              zoomOnPinch={false}
              zoomOnDoubleClick={false}
              preventScrolling={false}
              nodesFocusable={false}
              edgesFocusable={false}
              ariaLabelConfig={ARIA}
              proOptions={{ hideAttribution: true }}
            />
          </ReactFlowProvider>
          </LiveCluster.Provider>
        </div>

        <dl className="rc-stats">
          <div><dt>Available nodes</dt><dd>{alive}/{state.size}</dd></div>
          <div><dt>Committed writes</dt><dd>{committedWrites(state)}</dd></div>
        </dl>

        <div className="rc-actions">
          {all.length > 1 ? (
            all.map((node) => (
              <button key={node.id} type="button" className="rc-pill solid" onClick={() => act((current) => write(current, node.id))}>
                Write to {nameOf(node.id)}
              </button>
            ))
          ) : (
            <button type="button" className="rc-pill solid" onClick={() => act((current) => write(current))}>Send write</button>
          )}
          <button type="button" className="rc-pill outline" disabled={!leader} onClick={() => act((current) => leader && crash(current, leader.id))}>Fail leader</button>
          {crashed > 0 && (
            <button type="button" className="rc-pill outline" onClick={() => act((current) => current.nodes.forEach((node) => restart(current, node.id)))}>Recover node{crashed > 1 ? "s" : ""}</button>
          )}
          <button type="button" className="rc-pill ghost" onClick={() => reset()}>Reset</button>
        </div>

        <div className="rc-story" aria-live="polite">
          <motion.p key={story} initial={{ opacity: 0.35 }} animate={{ opacity: 1 }} transition={{ duration: 0.2 }}>
            {story}
          </motion.p>
        </div>

        <p className="rc-note">Educational demonstration, not a complete implementation of Raft.</p>

        <details className="rc-keys">
          <summary><span aria-hidden="true">?</span> Keyboard shortcuts</summary>
          <ul>
            <li><kbd>Tab</kbd> and <kbd>Shift</kbd>+<kbd>Tab</kbd> move between the nodes and the buttons.</li>
            <li><kbd>Enter</kbd> or <kbd>Space</kbd> on a node crashes it, or restarts it if it has crashed.</li>
            <li><kbd>Enter</kbd> or <kbd>Space</kbd> on a button presses it.</li>
          </ul>
        </details>

        <details className="rc-more">
          <summary>More experiments</summary>
          <div className="rc-more-body">
            <p className="rc-hint">Select a node in the drawing to crash it; select it again to restart it.</p>
            <div className="rc-row">
              <button type="button" className="rc-pill outline" aria-pressed={state.cutOff !== null} onClick={() => act((current) => (current.cutOff ? heal(current) : cutOffLeader(current)))}>
                {state.cutOff ? "Heal the network" : "Cut off the leader"}
              </button>
              <button type="button" className="rc-pill outline" onClick={() => setRunning(!running)}>{running ? "Pause" : "Run"}</button>
              <button type="button" className="rc-pill outline" disabled={running} onClick={() => act((current) => advance(current, current.now + 10))}>Step 10 ms</button>
            </div>
            <div className="rc-row">
              <fieldset className="rc-seg">
                <legend>Nodes</legend>
                {[3, 5].map((n) => (
                  <label key={n}><input type="radio" name="rc-size" checked={size === n} onChange={() => reset(n)} />{n}</label>
                ))}
              </fieldset>
              <fieldset className="rc-seg">
                <legend>Speed</legend>
                {SPEEDS.map((choice) => (
                  <label key={choice.label}><input type="radio" name="rc-speed" checked={speed === choice.rate} onChange={() => setSpeed(choice.rate)} />{choice.label}</label>
                ))}
              </fieldset>
            </div>
            <label className="rc-check"><input type="checkbox" checked={sameTimeouts} onChange={(event) => reset(size, event.target.checked)} />Give every node the same election timeout</label>
            <label className="rc-check"><input type="checkbox" checked={details} onChange={(event) => setDetails(event.target.checked)} />Show terms, election timers and logs on the nodes</label>
            <div className="rc-events">
              <h4>What happened</h4>
              <ol>
                {state.events.slice(0, 14).map((event, i) => (
                  <li key={`${event.at}-${i}`} className={event.kind}><span>{Math.round(event.at)} ms</span>{event.text}</li>
                ))}
                {state.events.length === 0 && <li className="info"><span>0 ms</span>Every node starts as a follower with its own election timer.</li>}
              </ol>
            </div>
          </div>
        </details>
        {state.violations.length > 0 && <p className="rc-alert" role="alert">Safety violated: {state.violations[0]}</p>}
      </section>
    </MotionConfig>
  );
}
