// "Crash the disk": a checksummed log on real bytes with a real CRC-32C
// (src/sim/tornlog.ts). The drawing is the bytes: written ones wait in the
// page cache, fsync moves them to the disk, and a power cut loses the rest.
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { createLog, flipByte, fsync, powerCut, recover, write, HEADER_LEN, type LogFile, type Recovery } from "../sim/tornlog.ts";
import { Pill, Range, SimCard } from "./kit.tsx";

const WORDS = ["paid 100", "paid 250", "refund 40", "paid 75", "refund 10"];

// Which part of a record each byte belongs to, walking the headers while they
// make sense.
function partsOf(data: Uint8Array): string[] {
  const parts: string[] = [];
  let at = 0;
  while (at < data.length) {
    const length = at + 4 <= data.length ? data[at] | (data[at + 1] << 8) : 0;
    const end = at + HEADER_LEN + length;
    for (let i = at; i < Math.min(end, data.length); i++) parts.push(i - at < 4 ? "length" : i - at < HEADER_LEN ? "checksum" : "payload");
    if (end <= at) break;
    at = end;
  }
  return parts;
}

const hex = (byte: number) => byte.toString(16).padStart(2, "0");

function Row(props: { name: string; sub: string; bytes: Uint8Array; offset: number; parts?: string[]; onFlip?: (at: number) => void; damaged?: Set<number> }) {
  const { name, sub, bytes, offset, parts, onFlip, damaged } = props;
  return (
    <div className="dk-row">
      <p className="dk-label"><strong>{name}</strong><span>{sub}</span></p>
      <ol className="dk-bytes" aria-label={`${name}: ${bytes.length} bytes`}>
        <AnimatePresence initial={false}>
          {[...bytes].map((byte, i) => {
            const at = offset + i;
            const kind = parts ? parts[i] : "cached";
            const cls = `dk-byte ${kind}${damaged?.has(at) ? " hit" : ""}`;
            return (
              <motion.li key={at} layoutId={`dk-${at}`} layout initial={{ opacity: 0, scale: 0.6 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, y: 8, transition: { duration: 0.25 } }} transition={{ type: "spring", stiffness: 420, damping: 34 }}>
                {onFlip ? (
                  <button type="button" className={cls} aria-label={`Damage byte ${at}, ${kind}`} onClick={() => onFlip(at)}>{hex(byte)}</button>
                ) : (
                  <span className={cls}>{hex(byte)}</span>
                )}
              </motion.li>
            );
          })}
        </AnimatePresence>
        {bytes.length === 0 && <li className="dk-empty">empty</li>}
      </ol>
    </div>
  );
}

export default function DiskLab() {
  const [log, setLog] = useState<LogFile>(() => createLog());
  const [next, setNext] = useState(0);
  const [reached, setReached] = useState(0);
  const [disk, setDisk] = useState<Uint8Array | null>(null);
  const [damaged, setDamaged] = useState<Set<number>>(new Set());
  const [result, setResult] = useState<Recovery | null>(null);

  const unsynced = log.cached.length;
  const torn = Math.min(reached, unsynced);
  const add = () => {
    setLog(write(log, WORDS[next % WORDS.length]));
    setNext(next + 1);
  };
  const sync = () => {
    setLog(fsync(log));
    setReached(0);
  };
  const cut = () => {
    setDisk(powerCut(log, torn));
    setResult(null);
  };
  const reset = () => {
    setLog(createLog());
    setNext(0);
    setReached(0);
    setDisk(null);
    setDamaged(new Set());
    setResult(null);
  };
  const flip = (at: number) => {
    setDisk(flipByte(disk!, at));
    setDamaged(new Set([...damaged, at]));
    setResult(null);
  };

  const lost = result?.status === "ok" ? log.acknowledged.length - result.records.length : 0;
  const status = disk === null
    ? { label: unsynced > 0 ? "Unsynced writes" : "Everything on disk", tone: unsynced > 0 ? ("warn" as const) : ("ok" as const) }
    : result === null
      ? { label: "Power cut", tone: "bad" as const }
      : result.status === "ok"
        ? { label: lost > 0 ? `${lost} acknowledged lost` : "Recovered", tone: lost > 0 ? ("bad" as const) : ("ok" as const) }
        : { label: "Refused to open", tone: "warn" as const };

  const story = disk === null
    ? log.acknowledged.length === 0
      ? "Write a few records. Each write() returns as soon as the bytes are in the page cache, in memory."
      : unsynced > 0
        ? `The program has reported ${log.acknowledged.length} ${log.acknowledged.length === 1 ? "write" : "writes"} done, but only ${log.synced} ${log.synced === 1 ? "is" : "are"} covered by fsync. The other ${unsynced} bytes are in memory only.`
        : `All ${log.acknowledged.length} records are on the disk: fsync returned, so they survive a power cut.`
    : result === null
      ? `The power failed. Memory is gone; ${disk.length} bytes made it to the disk. Reopen the log to see what recovery makes of them, or damage a byte first, as a failing disk might.`
      : result.status === "ok"
        ? `The log opened with ${result.records.length} ${result.records.length === 1 ? "record" : "records"}${result.truncated > 0 ? ` and cut off ${result.truncated} torn bytes` : ""}.${lost > 0 ? ` The program had reported ${log.acknowledged.length} writes done, so ${lost} acknowledged ${lost === 1 ? "write is" : "writes are"} gone: the price of reporting success before an fsync.` : ""}`
        : `The log refused to open. The record at byte ${result.offset} is damaged (${result.cause === "corrupt" ? "its checksum doesn't match" : "its length is impossible"}) and complete records follow it, so it isn't a torn tail. Dropping the rest quietly is how data disappears unnoticed.`;

  return (
    <SimCard
      title="Crash the disk"
      sub="Interactive lab · An append-only log with a CRC-32C per record"
      status={status}
      controls={
        disk === null && unsynced > 0 ? (
          <Range label="When the power fails, unsynced bytes that reached the disk" value={torn} min={0} max={unsynced} step={1} show={`${torn} of ${unsynced}`} onChange={setReached} />
        ) : undefined
      }
      stats={
        disk === null || result?.status !== "ok"
          ? [["Writes acknowledged", log.acknowledged.length], ["Covered by fsync", log.synced]]
          : [["Records recovered", result.records.length], ["Acknowledged and lost", lost]]
      }
      actions={
        disk === null ? (
          <>
            <Pill kind="solid" onClick={add}>Write a record</Pill>
            <Pill disabled={unsynced === 0} onClick={sync}>fsync</Pill>
            <Pill kind="danger" disabled={log.acknowledged.length === 0} onClick={cut}>Cut the power</Pill>
            <Pill kind="ghost" onClick={reset}>Start again</Pill>
          </>
        ) : (
          <>
            <Pill kind="solid" disabled={result !== null} onClick={() => setResult(recover(disk))}>Reopen the log</Pill>
            <Pill kind="ghost" onClick={reset}>Start again</Pill>
          </>
        )
      }
      story={story}
      note="The format, checksum and recovery follow the lesson's Rust code. The crash is simple: unsynced bytes reach the disk in order. A real disk can reorder writes and lose more."
      more={
        <>
          <ul className="sk-legend" aria-label="Legend">
            <li><i className="sw block dk-length" aria-hidden="true" />Length</li>
            <li><i className="sw block dk-checksum" aria-hidden="true" />Checksum</li>
            <li><i className="sw block dk-payload" aria-hidden="true" />Payload</li>
            <li><i className="sw block dk-cached" aria-hidden="true" />Not yet on disk</li>
          </ul>
          <p className="rc-hint">After a power cut, select a byte on the disk to damage it. Damage in the last record looks like a torn write, so it's cut off. Damage in an earlier record makes the log refuse to open: it can't prove the rest is safe to drop.</p>
          {result?.status === "ok" && result.records.length > 0 && <p className="rc-hint">Recovered: <span className="sk-mono">{result.records.join(" · ")}</span></p>}
        </>
      }
    >
      <div className="dk">
        {disk === null && (
          <Row name="Page cache" sub="in memory: lost if the power fails" bytes={log.cached} offset={log.durable.length} />
        )}
        <Row
          name="Disk"
          sub={disk === null ? "survives a power cut" : "after the crash: select a byte to damage it"}
          bytes={disk ?? log.durable}
          offset={0}
          parts={partsOf(disk ?? log.durable)}
          onFlip={disk !== null ? flip : undefined}
          damaged={damaged}
        />
      </div>
    </SimCard>
  );
}
