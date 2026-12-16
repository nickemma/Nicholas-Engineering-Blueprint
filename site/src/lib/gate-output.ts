// The browser side of the gate check (see src/lib/gates.ts). Pure, so the
// tests can feed it real gate output.
//
// The exit code decides. Every gate exits 0 only when it passes, and some
// passing gates print FAIL lines on purpose: their negative control runs a
// broken build and shows it being caught (Core 07's gate does). So FAIL lines
// are only shown to explain a non-zero exit.

export interface GateResult {
  passed: boolean;
  exitCode?: number;
  failures: string[]; // "FAIL" or "gate failed" lines, shown when it didn't pass
  reason: string; // one plain sentence
}

export function checkGateOutput(text: string): GateResult {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const exits = [...text.matchAll(/^gate exit: (\d+)\s*$/gm)].map((m) => Number(m[1]));
  const exitCode = exits.at(-1);
  const failures = lines.filter((line) => /^\s*FAIL\b/.test(line) || /\bgate failed\b/i.test(line)).map((l) => l.trim());
  let reason: string;
  if (!text.trim()) reason = "Paste the gate's output first.";
  else if (exitCode === undefined) reason = 'The output has no "gate exit:" line. Run the gate again with it added, and paste everything it prints.';
  else if (exitCode !== 0) reason = `The gate exited with ${exitCode}, so it didn't pass.${failures.length ? " The failing checks are listed below." : ""}`;
  else reason = "The gate exited with 0: it passed on the machine that ran it.";
  return { passed: exitCode === 0, exitCode, failures: exitCode === 0 ? [] : failures, reason };
}
