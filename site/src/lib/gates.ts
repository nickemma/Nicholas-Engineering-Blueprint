// Gate evidence: module gates count as passed only with pasted
// output, checked in the browser. Every gate exits 0 on success and prints
// "FAIL" or "gate failed" lines when a check fails, so one check fits them all:
// the learner adds `; echo "gate exit: $?"` to the gate command and pastes the
// whole output. It records what the pasted text says; it can't prove the run
// happened, and the page says so.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./content.ts";

export interface GateCheck {
  suffix: string; // what to add to the gate command
}

export const GATE_SUFFIX = '; echo "gate exit: $?"';

export function gateCheckFor(file: string): GateCheck | undefined {
  if (!/(^|\/)gate\/README\.md$/.test(file)) return undefined;
  const dir = path.join(ROOT, path.dirname(file));
  return fs.existsSync(path.join(dir, "run.sh")) ? { suffix: GATE_SUFFIX } : undefined;
}
