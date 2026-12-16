// "Tamper with the audit log": a hash chain, a Merkle root a witness has
// co-signed, and inclusion proofs, all with real SHA-256 (src/sim/audit.ts).
// The drawing is the chain; select a record to rewrite it.
import { useEffect, useState } from "react";
import {
  chain,
  checkpointOf,
  hex,
  inclusionProof,
  leafHash,
  textBytes,
  verifyChain,
  verifyInclusion,
  witnessAccepts,
  root,
  type Checkpoint,
} from "../sim/audit.ts";
import { Diagram, Pill, SimCard, type Box, type Link } from "./kit.tsx";

const START = [
  "09:01 alice logged in",
  "09:04 alice read job 12",
  "09:06 bob changed a role",
  "09:07 bob deleted job 12",
  "09:09 alice logged out",
];
const short = (hash: string) => `${hash.slice(0, 10)}…`;
const PER_ROW = 5;

interface Report {
  chainBroken: number | null;
  witnessOk: boolean;
  proofOk: boolean;
  proof: string[];
  root: string;
}

export default function AuditLab() {
  const [records, setRecords] = useState(START);
  const [links, setLinks] = useState<string[]>([]);
  const [checkpoint, setCheckpoint] = useState<Checkpoint | null>(null);
  const [selected, setSelected] = useState(3);
  const [report, setReport] = useState<Report | null>(null);

  useEffect(() => {
    (async () => {
      setLinks(await chain(START));
      setCheckpoint(await checkpointOf(START));
    })();
  }, []);

  useEffect(() => {
    if (!checkpoint || links.length === 0) return;
    let current = true;
    (async () => {
      const leaves = await Promise.all(records.map((record) => leafHash(textBytes(record))));
      const at = Math.min(selected, records.length - 1);
      const tree = await root(leaves);
      const proof = await inclusionProof(leaves, at);
      const next: Report = {
        chainBroken: await verifyChain(records, links),
        witnessOk: await witnessAccepts(records, checkpoint),
        proofOk: await verifyInclusion(leaves[at], at, records.length, proof, tree),
        proof: proof.map(hex),
        root: hex(tree),
      };
      if (current) setReport(next);
    })();
    return () => {
      current = false;
    };
  }, [records, links, checkpoint, selected]);

  const edit = (text: string) => setRecords(records.map((record, i) => (i === selected ? text : record)));
  const rewrite = async () => setLinks(await chain(records));
  const signNow = async () => {
    setLinks(await chain(records));
    setCheckpoint(await checkpointOf(records));
  };
  const append = async () => {
    const added = [...records, `09:${10 + records.length} carol logged in`];
    setRecords(added);
    setLinks(await chain(added));
  };
  const reset = async () => {
    setRecords(START);
    setLinks(await chain(START));
    setCheckpoint(await checkpointOf(START));
    setSelected(3);
  };

  const broken = report?.chainBroken ?? null;
  const tampered = records.some((record, i) => record !== START[i]) || records.length !== START.length;
  const status = !report
    ? { label: "Hashing…", tone: "info" as const }
    : broken !== null
      ? { label: "Chain broken", tone: "bad" as const }
      : !report.witnessOk
        ? { label: "Witness disagrees", tone: "bad" as const }
        : { label: "Verifies", tone: "ok" as const };
  const story = !report || !checkpoint
    ? "Computing SHA-256 hashes in your browser…"
    : broken !== null
      ? `Record ${broken} no longer matches its hash, so the chain breaks there. Every record after it is suspect too. Try recomputing the whole chain, as an attacker with write access would.`
      : !report.witnessOk
        ? `The chain verifies again, because you recomputed it, but the witness still holds the root of ${checkpoint.size} records it co-signed earlier, and this history doesn't match it. A chain alone proves nothing against someone who can rewrite all of it.`
        : tampered
          ? `Everything verifies: the witness co-signed this state, so this is now the agreed history. Change a record to try to rewrite it.`
          : "Five records, each hashed together with the one before it, and a witness holding a signed root. You're the attacker: select a record and change it.";

  const n = records.length;
  const boxes: Box[] = [
    ...records.map((_, i) => ({ id: `r${i}`, x: (i % PER_ROW) * 200, y: Math.floor(i / PER_ROW) * 110, w: 170, h: 74 })),
    // The witness sits under the newest record, which its root covers.
    { id: "witness", x: ((n - 1) % PER_ROW) * 200, y: Math.floor((n - 1) / PER_ROW) * 110 + 120, w: 170, h: 74 },
  ];
  const chainLinks: Link[] = records.slice(1).map((_, k) => {
    const i = k + 1;
    return { id: `l${i}`, from: `r${i - 1}`, to: `r${i}`, tone: broken !== null && i >= broken ? "bad" : "flow" };
  });
  const flowLinks: Link[] = [...chainLinks, { id: "w", from: `r${n - 1}`, to: "witness", tone: report && !report.witnessOk ? "bad" : "ok" }];
  const renderBox = (id: string) => {
    if (id === "witness") {
      return (
        <div className={`sk-box ${report && !report.witnessOk ? "bad" : "good"}`}>
          <strong>Witness</strong>
          <small>co-signed {checkpoint?.size ?? "…"} records</small>
          <small className="sk-mono">{checkpoint ? short(checkpoint.root) : ""}</small>
        </div>
      );
    }
    const i = Number(id.slice(1));
    const changed = records[i] !== START[i];
    const isBroken = broken !== null && i >= broken;
    return (
      <button
        type="button"
        className={`sk-box nodrag ${i === selected ? "primary" : isBroken ? "bad" : changed ? "warn" : ""}`}
        aria-pressed={i === selected}
        aria-label={`Record ${i}: ${records[i]}. Select to edit it.`}
        onClick={() => setSelected(i)}
      >
        <strong>Record {i}</strong>
        <small>{records[i]}</small>
        <small className="sk-mono">{links[i] ? short(links[i]) : ""}</small>
      </button>
    );
  };

  return (
    <SimCard
      title="Tamper with the audit log"
      sub="Interactive lab · A hash chain and a witnessed Merkle root, with real SHA-256"
      status={status}
      controls={
        <div className="sk-edit">
          <label htmlFor="audit-edit">Record {Math.min(selected, n - 1)}: you're the attacker, rewrite it</label>
          <input id="audit-edit" className="input" value={records[Math.min(selected, n - 1)]} onChange={(event) => edit(event.target.value)} />
        </div>
      }
      stats={[
        ["Hash chain", !report ? "…" : broken === null ? "Verifies" : `Breaks at record ${broken}`],
        ["Witness", !report ? "…" : report.witnessOk ? "Same history" : "History rewritten"],
      ]}
      actions={
        <>
          <Pill kind="solid" onClick={rewrite}>Recompute the chain</Pill>
          <Pill onClick={append}>Append a record</Pill>
          <Pill onClick={signNow}>Witness co-signs</Pill>
          <Pill kind="ghost" onClick={reset}>Reset</Pill>
        </>
      }
      story={story}
      note="Real SHA-256 from your browser's Web Crypto, with separate leaf and node tags (RFC 9162). The witness is simulated; in production it's a separate party you can't edit."
      more={
        report && (
          <>
            <h4 className="sk-subhead">Inclusion proof for record {Math.min(selected, n - 1)}</h4>
            <p className="rc-hint">{report.proof.length} hashes prove this record is in a log of {n}, without showing the others: {report.proofOk ? "it's in the tree" : "it isn't"}.</p>
            <ol className="sk-list sk-mono">{report.proof.map((hash, i) => <li key={`${hash}${i}`}>{short(hash)}</li>)}</ol>
            <p className="rc-hint">Root now: <span className="sk-mono">{short(report.root)}</span> · the witness holds: <span className="sk-mono">{checkpoint ? short(checkpoint.root) : ""}</span></p>
          </>
        )
      }
    >
      <Diagram label="The audit log as a hash chain: each record's hash covers the one before it, and a witness holds the co-signed root." boxes={boxes} links={flowLinks} render={renderBox} height={(Math.ceil(n / PER_ROW) + 1) * 115 + 20} />
    </SimCard>
  );
}
