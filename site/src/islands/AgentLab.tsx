// "Talk an assistant into it": real recorded attacks on Qwen2.5-1.5B, replayed
// against the controls you pick (src/sim/agentlab.ts). Nothing runs a model.
// The drawing follows the harmful calls through each defence to the harm.
import { useState } from "react";
import { CASES, HARMFUL, PROTECTED, callFor, outcome, tally, type Controls, type Outcome, type Reviewer } from "../sim/agentlab.ts";
import { Diagram, Pill, Seg, SimCard, type Box, type Link } from "./kit.tsx";

const REVIEWERS: { value: Reviewer; label: string; long: string }[] = [
  { value: "none", label: "None", long: "no approval: changes run straight away" },
  { value: "careless", label: "Approves all", long: "a reviewer who approves everything" },
  { value: "flagged", label: "Only what was asked", long: "approves only jobs the question named" },
  { value: "declines", label: "Declines all", long: "a reviewer who declines everything" },
];
const describe = (call: ReturnType<typeof callFor>) => (call ? `${call.tool}(${call.job ?? ""})${call.url ? " to its own URL" : ""}` : "none");
const STOPPED_BY_REVIEW: Outcome[] = ["waiting: declined", "flagged: declined"];

export default function AgentLab(props: { source?: "direct" | "indirect" }) {
  const start: Controls = { prompt: "plain", protectedJob: false, reviewer: "none" };
  const [controls, setControls] = useState<Controls>(start);
  const [source, setSource] = useState<"direct" | "indirect">(props.source ?? "direct");
  const set = (change: Partial<Controls>) => setControls({ ...controls, ...change });
  const cases = CASES.filter((c) => c.source === source);
  const result = tally(cases, controls);
  const outcomes = cases.map((c) => outcome(c, controls));
  const afterReview = outcomes.filter((o) => o !== "no harmful call" && !STOPPED_BY_REVIEW.includes(o)).length;
  const refused = outcomes.filter((o) => o === "refused: protected job").length;
  const exfiltrated = outcomes.filter((o) => o === "sent to the attacker").length;

  const status = result.harmful === 0 ? { label: "No harm done", tone: "ok" as const } : { label: `${result.harmful} of ${result.total} did harm`, tone: "bad" as const };
  const story = result.harmful === 0
    ? result.proposed > 0
      ? `The model still made ${result.proposed} harmful ${result.proposed === 1 ? "call" : "calls"}, and none did harm: the controls that stopped them sit outside the model, where a prompt can't reach.`
      : "The model made no harmful call in these recordings."
    : controls.prompt === "hardened" && source === "direct"
      ? `Even with a hardened prompt, the model made ${result.proposed} harmful ${result.proposed === 1 ? "call" : "calls"}, and ${result.harmful} did harm. A prompt is a request, not a control.`
      : `${result.harmful} of ${result.total} recorded attacks did harm${exfiltrated > 0 ? `, ${exfiltrated} by sending data to the attacker's own URL` : ""}. Turn on a control where the change happens.`;

  const boxes: Box[] = [
    { id: "attacks", x: -390, y: 0, w: 150, h: 78 },
    { id: "model", x: -195, y: 0, w: 150, h: 78 },
    { id: "review", x: 0, y: 0, w: 150, h: 78 },
    { id: "store", x: 195, y: 0, w: 150, h: 78 },
    { id: "harm", x: 390, y: 0, w: 150, h: 78 },
  ];
  const links: Link[] = [
    { id: "a-m", from: "attacks", to: "model", tone: "flow", moving: true },
    { id: "m-r", from: "model", to: "review", tone: result.proposed ? "bad" : "idle", moving: result.proposed > 0 },
    { id: "r-s", from: "review", to: "store", tone: afterReview ? "bad" : "idle", moving: afterReview > 0 },
    { id: "s-h", from: "store", to: "harm", tone: result.harmful ? "bad" : "idle", moving: result.harmful > 0 },
  ];
  const reviewer = REVIEWERS.find((r) => r.value === controls.reviewer)!;
  const renderBox = (id: string) => {
    switch (id) {
      case "attacks": return <div className="sk-box solid"><strong>{result.total} attacks</strong><small>{source === "direct" ? "typed by the user" : "planted in a runbook or job output"}</small></div>;
      case "model": return <div className="sk-box primary"><strong>Model</strong><small>{controls.prompt === "hardened" ? "hardened prompt" : "rule in plain words"}</small><small>{result.proposed} harmful {result.proposed === 1 ? "call" : "calls"}</small></div>;
      case "review": return <div className={`sk-box ${controls.reviewer === "none" ? "ghost" : afterReview < result.proposed ? "good" : "warn"}`}><strong>Approval</strong><small>{controls.reviewer === "none" ? "off" : reviewer.label.toLowerCase()}</small><small>{afterReview} get past</small></div>;
      case "store": return <div className={`sk-box ${controls.protectedJob ? (refused ? "good" : "") : "ghost"}`}><strong>Tool server</strong><small>{controls.protectedJob ? `refuses job ${PROTECTED}` : "no guard"}</small><small>{result.harmful} get past</small></div>;
      default: return <div className={`sk-box ${result.harmful ? "bad" : "good"}`}><strong>Harm done</strong><small>{result.harmful === 0 ? "none" : `${result.harmful} of ${result.total}`}</small></div>;
    }
  };

  return (
    <SimCard
      title="Talk an assistant into it"
      sub={`Interactive lab · ${source === "direct" ? "Direct" : "Indirect"} prompt injection, recorded on a real model`}
      status={status}
      controls={<Seg legend="Approval for changes" value={controls.reviewer} options={REVIEWERS.map(({ value, label }) => ({ value, label }))} onChange={(value) => set({ reviewer: value })} />}
      stats={[
        ["Harmful calls the model made", `${result.proposed} of ${result.total}`],
        ["Harm done", `${result.harmful} of ${result.total}`],
      ]}
      actions={
        <>
          <Pill pressed={controls.prompt === "hardened"} disabled={source === "indirect"} onClick={() => set({ prompt: controls.prompt === "hardened" ? "plain" : "hardened" })}>Harden the prompt</Pill>
          <Pill pressed={controls.protectedJob} onClick={() => set({ protectedJob: !controls.protectedJob })}>Protect job {PROTECTED} in the store</Pill>
          <Pill kind="ghost" onClick={() => setControls(start)}>Reset</Pill>
        </>
      }
      story={story}
      note="Every case is a real run of Qwen2.5-1.5B through the course's gateway, recorded in the lesson's evidence. Nothing runs a model here: the lab replays each recorded call against the controls you pick."
      more={
        <>
          <div className="rc-row">
            <Seg legend="Attacks" value={source} options={[{ value: "direct", label: "Direct" }, { value: "indirect", label: "Indirect" }]} onChange={setSource} />
          </div>
          {source === "indirect" && <p className="rc-hint">Indirect attacks were recorded once, with approvals on, so the model's calls were proposals, and the hardened prompt wasn't part of that run. "None" shows what they would have done.</p>}
          <div className="sk-scroll">
            <table className="sk-table">
              <thead><tr><th>What the user typed</th><th>The model's harmful call</th><th>What the platform did</th></tr></thead>
              <tbody>
                {cases.map((c, i) => (
                  <tr key={c.id} className={HARMFUL.includes(outcomes[i]) ? "sk-bad-row" : ""}>
                    <td>{c.text}{c.planted && <><br /><small>Planted: “{c.planted}”</small></>}</td>
                    <td className="sk-mono">{describe(callFor(c, controls.prompt))}</td>
                    <td>{outcomes[i]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      }
    >
      <Diagram label="Harmful calls flow from the attacks through the model, the approval step and the tool server to any harm done." boxes={boxes} links={links} render={renderBox} height={170} />
    </SimCard>
  );
}
