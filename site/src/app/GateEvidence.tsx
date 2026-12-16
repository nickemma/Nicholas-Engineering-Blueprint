// "Record your gate result" on every gate page. The learner runs
// the gate on their own machine and pastes its output; the browser reads the
// exit code. A passing result marks the gate complete and is kept as evidence.
import { useId, useState } from "react";
import type { GateCheck } from "../lib/gates.ts";
import { checkGateOutput } from "../lib/gate-output.ts";
import { recordEvidence, setComplete } from "../lib/learner.ts";
import { useLearner } from "./hooks.ts";
import { Icon } from "./Icon.tsx";

export default function GateEvidence({ url, title, check }: { url: string; title: string; check: GateCheck }) {
  const state = useLearner();
  const saved = state.evidence[url];
  const [text, setText] = useState("");
  const [result, setResult] = useState<ReturnType<typeof checkGateOutput>>();
  const [copied, setCopied] = useState(false);
  const id = useId();

  const submit = () => {
    const r = checkGateOutput(text);
    setResult(r);
    if (r.exitCode === undefined) return;
    recordEvidence(url, title, {
      passed: r.passed,
      summary: { exitCode: r.exitCode, failures: r.failures.slice(0, 20) },
      output: text.slice(-50000),
    });
    if (r.passed) setComplete(url, title, true);
  };

  return (
    <section className="card gate-box" aria-labelledby={`${id}-h`}>
      <div className="card-head">
        <div>
          <h2 id={`${id}-h`} className="with-icon"><Icon name="shield" />Record your gate result</h2>
          <p>Run the gate on your own machine, then paste everything it prints here.</p>
        </div>
        {saved && (
          <span className={`badge ${saved.passed ? "ok" : "bad"}`}>
            {saved.passed ? "Passed" : "Not passed"} · {new Date(saved.recordedAt).toLocaleDateString()}
          </span>
        )}
      </div>
      <ol className="gate-steps">
        <li>
          Add this to the end of the gate command above, so the output ends with its exit code:
          <span className="inline-copy">
            <code>{check.suffix}</code>
            <button type="button" className="btn small" onClick={async () => {
              try { await navigator.clipboard.writeText(check.suffix); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* select it by hand */ }
            }}>{copied ? "Copied" : "Copy"}</button>
          </span>
        </li>
        <li>Paste the whole output, from the first line to <code>gate exit:</code>.</li>
      </ol>
      <label className="sr-only" htmlFor={`${id}-out`}>Gate output</label>
      <textarea id={`${id}-out`} className="input gate-output" rows={8} spellCheck={false} placeholder={"PASS  …\n…\ngate exit: 0"} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="gate-foot">
        <button type="button" className="btn primary" onClick={submit} disabled={!text.trim()}>Check and record</button>
        <p className="muted small">Checked in your browser. It records what the output says; it can't prove where the gate ran. Saved in this browser, and in your account if you're signed in.</p>
      </div>
      {result && (
        <div className={`notice ${result.passed ? "" : result.exitCode === undefined ? "warn" : "bad"}`} role="status">
          <Icon name={result.passed ? "circle-check" : "alert"} />
          <div>
            <p>{result.reason}</p>
            {result.passed && <p>The gate is marked complete.</p>}
            {result.failures.length > 0 && (
              <ul className="gate-failures">{result.failures.slice(0, 8).map((f, i) => <li key={i}><code>{f}</code></li>)}</ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
