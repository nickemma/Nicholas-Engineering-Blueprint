// The pieces every simulation is built from, so each one has the layout of the
// Raft sample: title and status, the drawing, a few figures, one
// row of actions, one line saying what is happening, a short disclaimer, and
// the rest folded under "More experiments".
//
// The stack: React Flow for systems drawn as boxes and arrows,
// SVG with D3 scales and shapes for charts, Motion for movement. The
// simulation logic stays a pure, seeded function in src/sim/ underneath.
import {
  BaseEdge,
  Handle,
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
import { scaleBand, scaleLinear } from "d3-scale";
import { area, line } from "d3-shape";
import { MotionConfig, motion } from "motion/react";
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

// Frame ---------------------------------------------------------------------------------

export type Tone = "ok" | "warn" | "bad" | "info";

export interface SimCardProps {
  title: string;
  sub: string;
  status?: { label: string; tone: Tone };
  children: ReactNode; // the drawing
  controls?: ReactNode; // inputs the drawing needs to make sense (sliders), under it
  stats: [string, ReactNode][];
  actions: ReactNode;
  story: ReactNode;
  note: string;
  more?: ReactNode;
  alert?: ReactNode;
}

export function SimCard(props: SimCardProps) {
  const { title, sub, status, children, controls, stats, actions, story, note, more, alert } = props;
  const storyKey = typeof story === "string" ? story : undefined;
  return (
    <MotionConfig reducedMotion="user">
      <section className="rc sk" aria-label={title}>
        <header className="rc-head">
          <div>
            <h3 className="rc-title">{title}</h3>
            <p className="rc-sub">{sub}</p>
          </div>
          {status && <span className={`rc-badge ${status.tone}`}>{status.label}</span>}
        </header>
        <div className="sk-canvas">{children}</div>
        {controls && <div className="sk-controls">{controls}</div>}
        <dl className="rc-stats sk-stats" style={{ gridTemplateColumns: `repeat(${Math.min(stats.length, 4)}, minmax(0, 1fr))` }}>
          {stats.map(([label, value]) => (
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
          ))}
        </dl>
        <div className="rc-actions">{actions}</div>
        <div className="rc-story" aria-live="polite">
          <motion.div key={storyKey} initial={{ opacity: 0.35 }} animate={{ opacity: 1 }} transition={{ duration: 0.2 }}>
            {typeof story === "string" ? <p>{story}</p> : story}
          </motion.div>
        </div>
        <p className="rc-note">{note}</p>
        {more && (
          <details className="rc-more">
            <summary>More experiments</summary>
            <div className="rc-more-body">{more}</div>
          </details>
        )}
        {alert}
      </section>
    </MotionConfig>
  );
}

// Controls ------------------------------------------------------------------------------

// `fault` marks a toggle that breaks something (a node down, a controller
// stopped): pressed, it shows red. Other toggles show as switched on.
export function Pill(props: { kind?: "solid" | "outline" | "ghost" | "danger"; pressed?: boolean; fault?: boolean; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={`rc-pill ${props.kind ?? "outline"}${props.fault ? " fault" : ""}`} aria-pressed={props.pressed} disabled={props.disabled} onClick={props.onClick}>
      {props.children}
    </button>
  );
}

export function Seg<T extends string | number>(props: { legend: string; value: T; options: { value: T; label: string }[]; onChange: (value: T) => void; disabled?: boolean }) {
  const name = useId();
  return (
    <fieldset className="rc-seg" disabled={props.disabled}>
      <legend>{props.legend}</legend>
      {props.options.map((option) => (
        <label key={String(option.value)}>
          <input type="radio" name={name} checked={props.value === option.value} onChange={() => props.onChange(option.value)} />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}

export function Range(props: { label: string; value: number; min: number; max: number; step: number; show: string; onChange: (value: number) => void }) {
  const id = useId();
  const share = ((props.value - props.min) / (props.max - props.min)) * 100;
  return (
    <div className="sk-range">
      <label htmlFor={id}><span>{props.label}</span><output htmlFor={id}>{props.show}</output></label>
      <input id={id} type="range" min={props.min} max={props.max} step={props.step} value={props.value} style={{ "--fill": `${share}%` } as React.CSSProperties} onChange={(event) => props.onChange(Number(event.target.value))} />
    </div>
  );
}

export function Check(props: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <label className="rc-check"><input type="checkbox" checked={props.checked} onChange={(event) => props.onChange(event.target.checked)} />{props.children}</label>
  );
}

// Runs `tick` on a timer while `running`, unless the reader asked for less motion.
export function useTicker(running: boolean, ms: number, tick: () => void) {
  const latest = useRef(tick);
  latest.current = tick;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => latest.current(), ms);
    return () => clearInterval(timer);
  }, [running, ms]);
}

export const prefersLessMotion = () =>
  typeof matchMedia !== "undefined" && (matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.hasAttribute("data-reduced-motion"));

// Charts --------------------------------------------------------------------------------

export interface Series {
  name: string;
  tone: 1 | 2 | 3;
  values: ArrayLike<number>;
  dots?: boolean; // points instead of a line
  xs?: ArrayLike<number>; // its own x values, when they differ from the chart's
}

export interface Band {
  from: number;
  to: number;
  kind: "incident" | "alarm";
}

export interface ChartProps {
  label: string; // what the chart shows, for screen readers
  xs: ArrayLike<number>;
  series: Series[];
  xLabel: string;
  yLabel: string;
  yMax: number;
  yTicks: number[];
  xTicks?: number[];
  formatX: (x: number) => string;
  formatY: (y: number) => string;
  bands?: Band[];
  bandNames?: { incident?: string; alarm?: string };
  marker?: number; // a vertical line at this x
  height?: number;
  xDomain?: [number, number];
}

const CW = 720;
const CM = { top: 14, right: 18, bottom: 44, left: 62 };
// Coordinates are rounded so the server's render and the browser's agree to
// the digit (they can differ in the last place, and React refuses the page).
const r1 = (value: number) => Math.round(value * 10) / 10;

export function Chart(props: ChartProps) {
  const { label, xs, series, xLabel, yLabel, yMax, yTicks, formatX, formatY, bands = [], bandNames, marker, height = 260 } = props;
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const count = xs.length;
  const domain = props.xDomain ?? [xs[0], xs[count - 1]];
  const xs0 = scaleLinear().domain(domain).range([CM.left, CW - CM.right]);
  const ys0 = scaleLinear().domain([0, yMax]).range([height - CM.bottom, CM.top]).clamp(true);
  const x = Object.assign((value: number) => r1(xs0(value)), { invert: xs0.invert });
  const y = (value: number) => r1(ys0(value));
  const xTicks = props.xTicks ?? xs0.ticks(6);
  const pathOf = (s: Series) => {
    const own = s.xs ?? xs;
    const points = Array.from({ length: s.values.length }, (_, i) => [own[i], s.values[i]] as [number, number]);
    return line<[number, number]>().x((p) => x(p[0])).y((p) => y(p[1]))(points) ?? "";
  };
  const fillOf = (s: Series) => {
    const points = Array.from({ length: count }, (_, i) => [xs[i], s.values[i]] as [number, number]);
    return area<[number, number]>().x((p) => x(p[0])).y0(y(0)).y1((p) => y(p[1]))(points) ?? "";
  };
  const kinds = new Set(bands.map((band) => band.kind));
  const onMove = (event: React.PointerEvent<SVGRectElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const at = x.invert(CM.left + ((event.clientX - box.left) / box.width) * (CW - CM.left - CM.right));
    let best = 0;
    for (let i = 1; i < count; i++) if (Math.abs(xs[i] - at) < Math.abs(xs[best] - at)) best = i;
    setHover(best);
  };
  const onKey = (event: React.KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const stride = Math.max(1, Math.round(count / 40));
    setHover((at) => Math.max(0, Math.min(count - 1, (at ?? 0) + (event.key === "ArrowRight" ? stride : -stride))));
  };
  const rows = Array.from({ length: Math.min(count, 25) }, (_, i) => Math.round((i * (count - 1)) / Math.max(1, Math.min(count, 25) - 1)));
  const lines = series.filter((s) => !s.dots);
  const inPlot = (value: number) => value >= domain[0] && value <= domain[1];

  return (
    <div className="sk-chart">
      {(series.length > 1 || kinds.size > 0) && (
        <ul className="sk-legend" aria-label="Legend">
          {series.map((s) => <li key={s.name}><i className={`sw ${s.dots ? "dot" : "line"} t${s.tone}`} aria-hidden="true" />{s.name}</li>)}
          {kinds.has("incident") && <li><i className="sw block incident" aria-hidden="true" />{bandNames?.incident ?? "Incident"}</li>}
          {kinds.has("alarm") && <li><i className="sw block alarm" aria-hidden="true" />{bandNames?.alarm ?? "Alarm"}</li>}
        </ul>
      )}
      <svg viewBox={`0 0 ${CW} ${height}`} role="img" aria-label={label}>
        {bands.filter((b) => b.kind === "incident").map((b) => (
          <rect key={`i${b.from}`} className="sk-band incident" x={x(b.from)} width={Math.max(1.5, x(b.to) - x(b.from))} y={CM.top} height={height - CM.top - CM.bottom} />
        ))}
        {yTicks.map((tick) => (
          <g key={tick}>
            <line className={tick === 0 ? "sk-axis" : "sk-grid"} x1={CM.left} x2={CW - CM.right} y1={y(tick)} y2={y(tick)} />
            <text className="sk-tick" x={CM.left - 8} y={y(tick) + 4} textAnchor="end">{formatY(tick)}</text>
          </g>
        ))}
        {xTicks.filter(inPlot).map((tick) => (
          <text key={tick} className="sk-tick" x={x(tick)} y={height - CM.bottom + 18} textAnchor="middle">{formatX(tick)}</text>
        ))}
        <text className="sk-tick" x={(CM.left + CW - CM.right) / 2} y={height - 6} textAnchor="middle">{xLabel}</text>
        <text className="sk-tick" transform={`translate(14 ${(CM.top + height - CM.bottom) / 2}) rotate(-90)`} textAnchor="middle">{yLabel}</text>
        {lines.length === 1 && <motion.path className={`sk-fill t${lines[0].tone}`} initial={false} animate={{ d: fillOf(lines[0]) }} transition={{ duration: 0.35 }} />}
        {lines.map((s) => (
          <motion.path key={s.name} className={`sk-line t${s.tone}`} initial={false} animate={{ d: pathOf(s) }} transition={{ duration: 0.35 }} />
        ))}
        {series.filter((s) => s.dots).map((s) =>
          Array.from({ length: s.values.length }, (_, i) => {
            const own = s.xs ?? xs;
            return s.values[i] <= yMax && <motion.circle key={`${s.name}${i}`} className={`sk-dot t${s.tone}`} r={5} cx={x(own[i])} initial={false} animate={{ cy: y(s.values[i]) }} transition={{ duration: 0.35 }} />;
          }),
        )}
        {bands.filter((b) => b.kind === "alarm").map((b) => (
          <rect key={`a${b.from}`} className="sk-band alarm" x={x(b.from)} width={Math.max(3, x(b.to) - x(b.from))} y={height - CM.bottom - 8} height={8} rx={2} />
        ))}
        {marker !== undefined && <motion.line className="sk-marker" initial={false} animate={{ x1: x(marker), x2: x(marker) }} y1={CM.top} y2={height - CM.bottom} transition={{ duration: 0.2 }} />}
        {hover !== null && <line className="sk-hover" x1={x(xs[hover])} x2={x(xs[hover])} y1={CM.top} y2={height - CM.bottom} />}
        {hover !== null && lines.map((s) => <circle key={s.name} className={`sk-dot t${s.tone}`} cx={x(xs[hover])} cy={y(s.values[hover])} r={4.5} />)}
        <rect
          className="sk-hit"
          x={CM.left}
          y={CM.top}
          width={CW - CM.left - CM.right}
          height={height - CM.top - CM.bottom}
          tabIndex={0}
          aria-label={`${label} Use the left and right arrow keys to read values.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          onKeyDown={onKey}
          onFocus={() => setHover(0)}
          onBlur={() => setHover(null)}
        />
      </svg>
      <p className="sk-readout" role="status">
        {hover === null ? " " : <><strong>{formatX(xs[hover])}</strong>{series.filter((s) => !s.xs).map((s) => ` · ${s.name} ${formatY(s.values[hover])}`)}</>}
      </p>
      <button type="button" className="sk-table-btn" aria-expanded={table} onClick={() => setTable(!table)}>{table ? "Hide the table" : "Show as a table"}</button>
      {table && (
        <table className="sk-table">
          <thead><tr><th>{xLabel}</th>{series.filter((s) => !s.xs).map((s) => <th key={s.name}>{s.name}</th>)}</tr></thead>
          <tbody>
            {rows.map((i) => <tr key={i}><td>{formatX(xs[i])}</td>{series.filter((s) => !s.xs).map((s) => <td key={s.name}>{formatY(s.values[i])}</td>)}</tr>)}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function Bars(props: { label: string; values: number[]; names: string[]; reference?: number; yMax: number; yTicks: number[]; formatY: (y: number) => string; xLabel: string; describe: (i: number) => string; height?: number }) {
  const { values, names, reference, yMax, yTicks, formatY, xLabel, describe, height = 230 } = props;
  const [hover, setHover] = useState<number | null>(null);
  const x = scaleBand<number>().domain(values.map((_, i) => i)).range([CM.left, CW - CM.right]).padding(0.18);
  const ys0 = scaleLinear().domain([0, yMax]).range([height - CM.bottom, CM.top]).clamp(true);
  const y = (value: number) => r1(ys0(value));
  return (
    <div className="sk-chart">
      <svg viewBox={`0 0 ${CW} ${height}`} role="img" aria-label={props.label}>
        {yTicks.map((tick) => (
          <g key={tick}>
            <line className={tick === 0 ? "sk-axis" : "sk-grid"} x1={CM.left} x2={CW - CM.right} y1={y(tick)} y2={y(tick)} />
            <text className="sk-tick" x={CM.left - 8} y={y(tick) + 4} textAnchor="end">{formatY(tick)}</text>
          </g>
        ))}
        {values.map((value, i) => (
          <g key={i}>
            <motion.rect className="sk-bar" x={x(i)} width={x.bandwidth()} rx={4} initial={false} animate={{ y: y(value), height: Math.max(0, y(0) - y(value)) }} transition={{ type: "spring", stiffness: 260, damping: 28 }} />
            <rect className="sk-hit" x={(x(i) ?? 0) - 3} width={x.bandwidth() + 6} y={CM.top} height={height - CM.top - CM.bottom} tabIndex={0} aria-label={describe(i)} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)} onFocus={() => setHover(i)} onBlur={() => setHover(null)} />
            <text className="sk-tick" x={(x(i) ?? 0) + x.bandwidth() / 2} y={height - CM.bottom + 18} textAnchor="middle">{names[i]}</text>
          </g>
        ))}
        {reference !== undefined && <line className="sk-reference" x1={CM.left} x2={CW - CM.right} y1={y(reference)} y2={y(reference)} />}
        <text className="sk-tick" x={(CM.left + CW - CM.right) / 2} y={height - 6} textAnchor="middle">{xLabel}</text>
      </svg>
      <p className="sk-readout" role="status">{hover === null ? " " : describe(hover)}</p>
    </div>
  );
}

// Diagrams (React Flow) -------------------------------------------------------------------

export interface Box {
  id: string;
  x: number; // centre, in diagram units
  y: number;
  w: number;
  h: number;
}

export interface Link {
  id: string;
  from: string;
  to: string;
  tone?: "flow" | "idle" | "bad" | "ok";
  moving?: boolean; // dashes travel along it while traffic flows
  label?: string;
}

// Box contents come through context: the node objects React Flow holds stay
// the same between renders, or it loses their measurements and draws no edges
// (the gotcha found building the Raft lab).
const BoxContent = createContext<(id: string) => ReactNode>(() => null);

function BoxView({ id, width, height }: NodeProps<Node>) {
  const render = useContext(BoxContent);
  return (
    <div className="sk-box-slot" style={{ width, height }}>
      <Handle type="source" position={Position.Top} className="rc-handle" isConnectable={false} />
      <Handle type="target" position={Position.Top} className="rc-handle" isConnectable={false} />
      {render(id)}
    </div>
  );
}

interface LinkData extends Record<string, unknown> {
  tone: Link["tone"];
  moving: boolean;
  label?: string;
  sw: number;
  sh: number;
  tw: number;
  th: number;
}

function LinkView({ id, sourceX, sourceY, targetX, targetY, data }: EdgeProps<Edge<LinkData>>) {
  const { tone = "flow", moving = false, label, sw = 0, sh = 0, tw = 0, th = 0 } = data ?? ({} as LinkData);
  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  const trim = (w: number, h: number) => Math.min(Math.abs((w / 2 + 5) / (ux || 1e-9)), Math.abs((h / 2 + 5) / (uy || 1e-9)));
  const a = trim(sw, sh);
  const b = trim(tw, th);
  const [path, lx, ly] = getStraightPath({ sourceX: sourceX + ux * a, sourceY: sourceY + uy * a, targetX: targetX - ux * b, targetY: targetY - uy * b });
  return (
    <>
      <BaseEdge id={id} path={path} className={`sk-link ${tone}${moving ? " moving" : ""}`} markerEnd={`url(#sk-head-${tone})`} />
      {label && (
        <foreignObject x={lx - 70} y={ly - 13} width={140} height={26} className="sk-link-label-box">
          <span className={`sk-link-label ${tone}`}>{label}</span>
        </foreignObject>
      )}
    </>
  );
}

const nodeTypes = { box: BoxView };
const edgeTypes = { link: LinkView };

// React Flow's own screen-reader text describes moving and deleting nodes,
// which a lab's diagram doesn't allow. The diagram's label describes it.
const DIAGRAM_ARIA = {
  "node.a11yDescription.default": "Part of the diagram.",
  "node.a11yDescription.keyboardDisabled": "Part of the diagram.",
  "edge.a11yDescription.default": "A connection in the diagram.",
};
export function Diagram(props: { boxes: Box[]; links: Link[]; render: (id: string) => ReactNode; height?: number; label: string }) {
  const { boxes, links, render, height = 320, label } = props;
  const holder = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(860);
  useEffect(() => {
    if (!holder.current) return;
    const observer = new ResizeObserver(([entry]) => setRoom(entry.contentRect.width));
    observer.observe(holder.current);
    return () => observer.disconnect();
  }, []);
  const shape = boxes.map((b) => `${b.id}:${b.x},${b.y},${b.w},${b.h}`).join("|");
  const nodes: Node[] = useMemo(
    () => boxes.map((b) => ({ id: b.id, type: "box", position: { x: b.x - b.w / 2, y: b.y - b.h / 2 }, data: {}, width: b.w, height: b.h, draggable: false, selectable: false })),
    [shape],
  );
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const edges: Edge<LinkData>[] = links
    .filter((l) => byId.has(l.from) && byId.has(l.to))
    .map((l) => ({
      id: l.id,
      source: l.from,
      target: l.to,
      type: "link",
      selectable: false,
      data: { tone: l.tone ?? "flow", moving: Boolean(l.moving), label: l.label, sw: byId.get(l.from)!.w, sh: byId.get(l.from)!.h, tw: byId.get(l.to)!.w, th: byId.get(l.to)!.h },
    }));
  const left = Math.min(...boxes.map((b) => b.x - b.w / 2));
  const right = Math.max(...boxes.map((b) => b.x + b.w / 2));
  const top = Math.min(...boxes.map((b) => b.y - b.h / 2));
  const bottom = Math.max(...boxes.map((b) => b.y + b.h / 2));
  const pad = 18;
  // Below MIN_ZOOM the labels stop being readable, so a narrow card keeps that
  // size and scrolls sideways instead. A scaled-down diagram also drops the
  // empty band its fixed height would leave.
  const MIN_ZOOM = 0.6;
  const fit = Math.min(1, (room - 2 * pad) / (right - left), (height - 2 * pad) / (bottom - top));
  const zoom = Math.max(fit, Math.min(MIN_ZOOM, (height - 2 * pad) / (bottom - top)));
  const wide = zoom > fit;
  const width = wide ? Math.ceil((right - left) * zoom + 2 * pad) : room;
  const tall = zoom < 1 ? Math.min(height, Math.ceil((bottom - top) * zoom + 2 * pad)) : height;
  const viewport = { zoom, x: width / 2 - ((left + right) / 2) * zoom, y: tall / 2 - ((top + bottom) / 2) * zoom };
  return (
    <div className="sk-flow-holder" ref={holder}>
    <div className={wide ? "sk-flow-scroll" : undefined} tabIndex={wide ? 0 : undefined} aria-label={wide ? `${label}, scrolls sideways` : undefined} role={wide ? "region" : undefined}>
    <div className="sk-flow" style={{ height: tall, width: wide ? width : undefined }} role="group" aria-label={label}>
      <svg width="0" height="0" aria-hidden="true" style={{ position: "absolute" }}>
        <defs>
          {["flow", "idle", "bad", "ok"].map((tone) => (
            <marker key={tone} id={`sk-head-${tone}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0 0 10 5 0 10z" className={`sk-head ${tone}`} />
            </marker>
          ))}
        </defs>
      </svg>
      <BoxContent.Provider value={render}>
        <ReactFlowProvider>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            viewport={viewport}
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
            ariaLabelConfig={DIAGRAM_ARIA}
            proOptions={{ hideAttribution: true }}
          />
        </ReactFlowProvider>
      </BoxContent.Provider>
    </div>
    </div>
    {wide && <p className="sk-swipe">Swipe sideways to see the whole diagram.</p>}
    </div>
  );
}
