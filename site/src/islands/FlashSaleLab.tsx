// "Break a flash-sale seat engine": three regions sell the last two seats on
// one flight (src/sim/flashsale.ts). The run is exact for a seed; the drawing
// replays it beside the numbers.
import { useEffect, useMemo, useState } from "react";
import { CRASH_AT_MS, DELAY, GAP_MS, GIVE_UP_MS, JFK, LHR, LOS, REGIONS, SEATS, linked, run, type Mode, type SaleEvent } from "../sim/flashsale.ts";
import { Diagram, Pill, SimCard, prefersLessMotion, useTicker, type Box, type Link } from "./kit.tsx";

const ENGINES: { value: Mode; label: string; sub: string }[] = [
  { value: "lww", label: "Last-write-wins", sub: "each region sells from its own copy" },
  { value: "raft", label: "Raft quorum", sub: "a sale counts once a majority has it" },
];
// The dot colours the Raft lab's event list already has.
const DOT: Record<SaleEvent["kind"], string> = { sale: "commit", elect: "leader", fault: "fault", refuse: "fault", sync: "fault", info: "write" };
const STEP_MS = 16; // simulated time per frame
const DEFAULT_SEED = 2; // a sale last-write-wins gets right, until LOS is cut off

export default function FlashSaleLab() {
  const [mode, setMode] = useState<Mode>("lww");
  const [isolateLos, setIsolateLos] = useState(false);
  const [crashLeader, setCrashLeader] = useState(false);
  const [seed, setSeed] = useState(DEFAULT_SEED);
  const result = useMemo(() => run({ mode, isolateLos, crashLeader: mode === "raft" && crashLeader, seed }), [mode, isolateLos, crashLeader, seed]);
  const end = result.end;
  const [now, setNow] = useState(end);
  const [playing, setPlaying] = useState(false);
  useTicker(playing, 40, () => setNow((t) => (t >= end ? (setPlaying(false), end) : Math.min(end, t + STEP_MS))));
  const replay = () => {
    if (prefersLessMotion()) return setNow(end);
    setNow(0);
    setPlaying(true);
  };
  useEffect(() => replay(), [mode, isolateLos, crashLeader, seed]);

  const done = result.checkouts.filter((c) => c.answeredAt <= now);
  const confirmedNow = done.filter((c) => c.outcome === "confirmed").length;
  const refusedNow = done.length - confirmedNow;
  const finished = now >= end;
  const happened = result.events.filter((e) => e.at <= now);
  const story = happened.at(-1)?.text ?? "";
  const oversold = result.confirmed > SEATS;
  const status = !finished
    ? { label: `Selling: ${confirmedNow} confirmed`, tone: confirmedNow > SEATS ? ("bad" as const) : ("info" as const) }
    : oversold
      ? { label: `Oversold: ${result.confirmed} tickets, ${SEATS} seats`, tone: "bad" as const }
      : result.timedOut > 0
        ? { label: `Never oversold · ${result.timedOut} gave up`, tone: "warn" as const }
        : { label: `${result.confirmed} tickets, ${SEATS} seats`, tone: "ok" as const };

  const leaderAt = (t: number) => (result.leaders.filter((l) => l.from <= t).at(-1)?.region ?? -1);
  const role = (r: number) => {
    if (mode === "lww") return "sells from its own copy";
    if (crashLeader && r === LOS && now >= CRASH_AT_MS) return "crashed";
    if (isolateLos && r === LOS) return "cut off: can't commit";
    return leaderAt(now) === r ? "leader" : leaderAt(now) === -1 || (isolateLos && leaderAt(now) === LOS) ? "follower, no leader" : "follower";
  };
  const tone = (r: number) => {
    const shown = role(r);
    if (shown === "crashed" || shown.startsWith("cut off")) return "bad";
    if (shown === "leader") return "primary";
    if (shown.includes("no leader")) return "warn";
    return "solid";
  };
  const boxes: Box[] = [
    { id: "LHR", x: 0, y: -70, w: 144, h: 74 },
    { id: "LOS", x: -150, y: 80, w: 144, h: 74 },
    { id: "JFK", x: 150, y: 80, w: 144, h: 74 },
  ];
  const live = !finished && now < 1500;
  const edge = (a: number, b: number): Link => {
    const cut = !linked({ mode, isolateLos, crashLeader, seed }, a, b);
    const down = mode === "raft" && crashLeader && now >= CRASH_AT_MS && (a === LOS || b === LOS);
    return {
      id: `${REGIONS[a]}-${REGIONS[b]}`,
      from: REGIONS[a],
      to: REGIONS[b],
      tone: cut ? "bad" : down ? "idle" : "flow",
      moving: live && !cut && !down,
      label: cut ? "cut" : `${DELAY[a][b]} ms`,
    };
  };
  const links: Link[] = [edge(LOS, LHR), edge(LHR, JFK), edge(LOS, JFK)];
  const renderBox = (id: string) => {
    const r = REGIONS.indexOf(id as (typeof REGIONS)[number]);
    const tickets = done.filter((c) => c.region === r && c.outcome === "confirmed").length;
    const waiting = result.checkouts.filter((c) => c.region === r && c.at <= now && c.answeredAt > now).length;
    return (
      <div className={`sk-box ${tone(r)}`}>
        <strong>{id}</strong>
        <small>{role(r)}</small>
        <small>{tickets} ticket{tickets === 1 ? "" : "s"} confirmed{waiting > 0 ? ` · ${waiting} waiting` : ""}</small>
      </div>
    );
  };
  const engine = ENGINES.find((e) => e.value === mode)!;

  return (
    <SimCard
      title="Break a flash-sale seat engine"
      sub={`Interactive lab · ${engine.label}: ${engine.sub}`}
      status={status}
      stats={[
        ["Tickets confirmed", `${confirmedNow} for ${SEATS} seats`],
        ["Buyers refused", String(refusedNow)],
        ["Slowest checkout", finished ? (result.slowest >= GIVE_UP_MS ? `${GIVE_UP_MS} ms (gave up)` : `${Math.round(result.slowest)} ms`) : "…"],
      ]}
      actions={
        <>
          {ENGINES.map((e) => (
            <Pill key={e.value} kind={mode === e.value ? "solid" : "outline"} onClick={() => setMode(e.value)}>{e.label}</Pill>
          ))}
          <Pill kind="outline" fault pressed={isolateLos} onClick={() => setIsolateLos(!isolateLos)}>{isolateLos ? "Heal LOS" : "Isolate LOS"}</Pill>
          <Pill kind="outline" fault pressed={mode === "raft" && crashLeader} disabled={mode === "lww"} onClick={() => setCrashLeader(!crashLeader)}>{crashLeader && mode === "raft" ? "Restore leader" : "Crash leader"}</Pill>
          <Pill kind="ghost" onClick={() => setSeed((s) => s + 1)}>Run again</Pill>
          <Pill kind="ghost" onClick={replay}>Replay</Pill>
        </>
      }
      story={story}
      note={`A model, not a benchmark. The link delays are typical one-way times between Lagos, London and New York. Each region's waiting room lets a buyer through to checkout about every ${GAP_MS} ms, and a buyer gives up after ${GIVE_UP_MS / 1000} s. Real engines add seat holds, retries and idempotency keys.`}
      more={
        <>
          <p className="rc-hint">
            {mode === "lww"
              ? "Last-write-wins has no leader, so Crash leader does nothing here. Run it again a few times without the cut: two regions that sell within one network delay of each other both confirm, and one of their counts is overwritten."
              : "With LOS cut off, its buyers can't reach a majority and give up. LHR and JFK wait for an election, then keep selling. Crash the leader instead and every region waits for the election."}
          </p>
          <p className="rc-hint">Why isolate LOS from both regions? Cut only the LOS–LHR link and nothing happens: both still reach JFK, so the cluster still has one majority. A partition matters when it leaves a region on its own.</p>
          <div className="rc-events">
            <h4>What happened</h4>
            <ol>
              {happened.slice().reverse().slice(0, 12).map((event, i) => (
                <li key={`${event.at}-${i}`} className={DOT[event.kind]}>
                  <span>{Math.round(event.at)} ms</span>
                  {event.text}
                </li>
              ))}
            </ol>
          </div>
        </>
      }
    >
      <Diagram label={`Three regions, ${REGIONS.join(", ")}, selling ${SEATS} seats. ${isolateLos ? "LOS is cut off from both others." : "All three can reach each other."}`} boxes={boxes} links={links} render={renderBox} height={230} />
    </SimCard>
  );
}

