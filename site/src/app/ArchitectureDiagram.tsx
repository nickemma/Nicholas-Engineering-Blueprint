// Switchyard's architecture (the diagram in JOURNEY.md, "Switchyard, the core
// system"), drawn with React Flow. Each box links to the core
// module that builds it and turns green when that module is done.
import {
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useLearner } from "./hooks.ts";

export interface DiagramModule {
  url: string;
  title: string;
  steps: string[];
}

interface Box {
  id: string;
  x: number;
  y: number;
  title: string;
  sub: string;
  core?: string; // the core module number that builds it
  kind?: "go" | "rust" | "store" | "outside";
}

const W = 196;
const H = 74;
const BOXES: Box[] = [
  { id: "clients", x: 0, y: 140, title: "Clients", sub: "HTTP / gRPC", kind: "outside" },
  { id: "kload", x: 0, y: 0, title: "kload", sub: "Python, open-loop load", core: "02" },
  { id: "cp", x: 280, y: 140, title: "Go control plane", sub: "jobs, desired state, reconciler", core: "01", kind: "go" },
  { id: "pg", x: 280, y: 290, title: "PostgreSQL", sub: "durable jobs, in Docker", core: "03", kind: "store" },
  { id: "raft", x: 280, y: 0, title: "Replicated metadata", sub: "your own Raft", core: "07", kind: "store" },
  { id: "dp", x: 600, y: 140, title: "Rust data plane", sub: "frame parser, ring buffer", core: "05", kind: "rust" },
  { id: "klog", x: 880, y: 140, title: "klog", sub: "crash-safe log", core: "04", kind: "store" },
  { id: "obs", x: 600, y: 290, title: "Metrics · traces", sub: "flame graphs, profiling", core: "06" },
];

const EDGES: { from: string; to: string; label?: string; core?: string; dashed?: boolean; source?: Position; target?: Position }[] = [
  { from: "clients", to: "cp", label: "HTTP / gRPC" },
  { from: "kload", to: "cp", label: "measures", dashed: true, source: Position.Right, target: Position.Left },
  { from: "cp", to: "pg", source: Position.Bottom, target: Position.Top },
  { from: "cp", to: "raft", label: "Raft", source: Position.Top, target: Position.Bottom },
  { from: "cp", to: "dp", label: "framed wire · mTLS (Core 06, 08)", core: "08" },
  { from: "dp", to: "klog" },
  { from: "obs", to: "dp", label: "observes", dashed: true, source: Position.Top, target: Position.Bottom },
];

interface Live {
  modules: Record<string, DiagramModule>;
  done: (core?: string) => boolean;
}
const LiveContext = createContext<Live>({ modules: {}, done: () => false });

function BoxNode({ data }: NodeProps<Node<{ box: Box }>>) {
  const { modules, done } = useContext(LiveContext);
  const box = data.box;
  const module = box.core ? modules[box.core] : undefined;
  const built = done(box.core);
  const body = (
    <>
      <strong>{box.title}</strong>
      <span>{box.sub}</span>
      {module && <em>{built ? "Built · " : ""}Core {box.core}</em>}
    </>
  );
  return (
    <div className={`arch-node ${box.kind ?? ""} ${built ? "built" : ""}`}>
      {[Position.Left, Position.Right, Position.Top, Position.Bottom].map((p) => (
        <span key={p}>
          <Handle type="target" position={p} id={`t-${p}`} className="arch-handle" />
          <Handle type="source" position={p} id={`s-${p}`} className="arch-handle" />
        </span>
      ))}
      {module ? <a href={module.url} title={`Built in ${module.title}`}>{body}</a> : <div className="arch-static">{body}</div>}
    </div>
  );
}

const nodeTypes = { box: BoxNode };

export default function ArchitectureDiagram({ modules }: { modules: Record<string, DiagramModule> }) {
  const state = useLearner();
  const holder = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 900, height: 400 });

  useEffect(() => {
    if (!holder.current) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(holder.current);
    return () => observer.disconnect();
  }, []);

  const nodes = useMemo<Node[]>(
    () => BOXES.map((box) => ({ id: box.id, type: "box", position: { x: box.x, y: box.y }, data: { box }, width: W, height: H })),
    [],
  );
  const edges = useMemo<Edge[]>(
    () =>
      EDGES.map((e) => ({
        id: `${e.from}-${e.to}`,
        source: e.from,
        target: e.to,
        sourceHandle: `s-${e.source ?? Position.Right}`,
        targetHandle: `t-${e.target ?? Position.Left}`,
        type: "smoothstep",
        label: e.label,
        className: e.dashed ? "arch-edge dashed" : "arch-edge",
        labelBgPadding: [6, 3] as [number, number],
        labelBgBorderRadius: 6,
        labelBgStyle: { fill: "var(--surface)" },
        labelStyle: { fill: "var(--text-2)", fontSize: 12, fontWeight: 600 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
      })),
    [],
  );

  const live = useMemo<Live>(
    () => ({
      modules,
      done: (core) => {
        const steps = core ? modules[core]?.steps ?? [] : [];
        return steps.length > 0 && steps.every((url) => state.progress[url]?.complete);
      },
    }),
    [modules, state],
  );

  // Fit all boxes in the holder, with padding (fitView ignores padding here).
  const left = Math.min(...BOXES.map((b) => b.x));
  const right = Math.max(...BOXES.map((b) => b.x)) + W;
  const top = Math.min(...BOXES.map((b) => b.y));
  const bottom = Math.max(...BOXES.map((b) => b.y)) + H;
  const pad = 24;
  const zoom = Math.min(1.1, (size.width - 2 * pad) / (right - left), (size.height - 2 * pad) / (bottom - top));
  const viewport = { zoom, x: size.width / 2 - ((left + right) / 2) * zoom, y: size.height / 2 - ((top + bottom) / 2) * zoom };

  return (
    <figure className="arch">
      <div className="arch-flow" ref={holder}>
        <LiveContext.Provider value={live}>
          <ReactFlowProvider>
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              viewport={viewport}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              panOnDrag={false}
              zoomOnScroll={false}
              zoomOnPinch={false}
              zoomOnDoubleClick={false}
              preventScrolling={false}
              proOptions={{ hideAttribution: true }}
            />
          </ReactFlowProvider>
        </LiveContext.Provider>
      </div>
      <figcaption>
        <span><i className="key go" />Go</span>
        <span><i className="key rust" />Rust</span>
        <span><i className="key store" />Storage</span>
        <span><i className="key built" />Built (module done)</span>
        <span className="muted">Each box links to the core module that builds it.</span>
      </figcaption>
    </figure>
  );
}
