// "Burn the error budget": multi-window, multi-burn-rate alerts against an SLO
// of 99.9% over 30 days (src/sim/burnrate.ts). The drawing is the error rate
// feeding three alert rules; each lights up if it fired.
import { useMemo, useState } from "react";
import { BUDGET, MINUTES, RULES, budgetSpent, burnRate, errorSeries, evaluate, naive, type Firing } from "../sim/burnrate.ts";
import { Chart, Diagram, Pill, Range, SimCard, type Box, type Link } from "./kit.tsx";

const START = 1440;
const LEAD_IN = 180;
const PRESETS = [
  { value: "outage", label: "Full outage", errorRate: 100, minutes: 10 },
  { value: "partial", label: "Partial failure", errorRate: 2, minutes: 360 },
  { value: "leak", label: "Slow leak", errorRate: 0.4, minutes: 4320 },
  { value: "blip", label: "A small blip", errorRate: 5, minutes: 5 },
];

function duration(minutes: number): string {
  if (minutes < 120) return `${Math.round(minutes)} min`;
  if (minutes < 2880) return `${(minutes / 60).toFixed(minutes < 600 ? 1 : 0)} h`;
  return `${(minutes / 1440).toFixed(1)} days`;
}
const fired = (firings: Firing[]) => (firings.length === 0 ? "Quiet" : `After ${duration(firings[0].from - START)}`);

export default function BurnRateLab() {
  const [preset, setPreset] = useState("outage");
  const [errorPercent, setError] = useState(100);
  const [minutes, setMinutes] = useState(10);
  const choose = (value: string) => {
    const chosen = PRESETS.find((item) => item.value === value)!;
    setPreset(value);
    setError(chosen.errorRate);
    setMinutes(chosen.minutes);
  };

  const result = useMemo(() => {
    const errors = errorSeries([{ start: START, minutes, errorRate: errorPercent / 100 }]);
    const firings = RULES.map((rule) => ({ rule, firings: evaluate(errors, rule) }));
    const spent = budgetSpent(errors);
    const burn = burnRate(errors);
    const from = START - LEAD_IN;
    const to = Math.min(MINUTES, START + minutes + Math.max(360, minutes / 2));
    const stride = Math.max(1, Math.round((to - from) / 400));
    const xs: number[] = [];
    const spentSeries: number[] = [];
    const burnSeries: number[] = [];
    for (let t = from; t < to; t += stride) {
      xs.push((t - START) / 60);
      spentSeries.push(spent[t]);
      burnSeries.push(burn[t]);
    }
    return { firings, naive: naive(errors), spent: spent[MINUTES - 1], xs, spentSeries, burnSeries, end: (to - START) / 60 };
  }, [errorPercent, minutes]);

  const hours = (t: number) => Math.min((t - START) / 60, result.end);
  const incident = { from: 0, to: hours(START + minutes), kind: "incident" as const };
  const page = result.firings.find(({ rule }) => rule.severity === "page")!;
  const ticket = result.firings.find(({ rule }) => rule.severity === "ticket")!;
  const alarms = page.firings.map((f) => ({ from: hours(f.from), to: hours(f.to), kind: "alarm" as const }));
  const yMax = Math.max(20, Math.ceil(Math.max(...result.burnSeries, 1) / 20) * 20);
  const budgetMax = Math.max(0.25, Math.ceil(result.spent * 4) / 4);
  const spentPct = `${(result.spent * 100).toFixed(1)}%`;
  const naiveCount = result.naive.length;

  const status = page.firings.length > 0 ? { label: "Paging", tone: "bad" as const } : ticket.firings.length > 0 ? { label: "Ticket filed", tone: "warn" as const } : { label: "Quiet", tone: "ok" as const };
  const story = page.firings.length > 0
    ? `This burns budget fast enough to wake someone: ${spentPct} of the month's budget is gone, and the page fired ${duration(page.firings[0].from - START)} in.`
    : ticket.firings.length > 0
      ? `Too slow to page, too costly to ignore: ${spentPct} of the budget burned, so a ticket was filed ${duration(ticket.firings[0].from - START)} in, for working hours.`
      : `${spentPct} of the month's budget spent. Not worth anyone's time, and neither burn-rate rule fired${naiveCount > 0 ? `. A plain 0.1% threshold would have fired ${naiveCount === 1 ? "once" : `${naiveCount} times`}` : ""}.`;

  const boxes: Box[] = [
    { id: "errors", x: -250, y: 0, w: 150, h: 64 },
    { id: "page", x: 30, y: -70, w: 230, h: 52 },
    { id: "ticket", x: 30, y: 0, w: 230, h: 52 },
    { id: "naive", x: 30, y: 70, w: 230, h: 52 },
  ];
  const links: Link[] = [
    { id: "e-p", from: "errors", to: "page", tone: page.firings.length ? "bad" : "idle", moving: page.firings.length > 0 },
    { id: "e-t", from: "errors", to: "ticket", tone: ticket.firings.length ? "flow" : "idle", moving: ticket.firings.length > 0 },
    { id: "e-n", from: "errors", to: "naive", tone: naiveCount ? "flow" : "idle", moving: naiveCount > 0 },
  ];
  const renderBox = (id: string) => {
    if (id === "errors") return <div className="sk-box solid"><strong>{errorPercent}% failing</strong><small>for {duration(minutes)}</small></div>;
    if (id === "page") return <div className={`sk-box ${page.firings.length ? "bad" : "ghost"}`}><strong>Page: 1 h and 6 h burn</strong><small>{fired(page.firings)}</small></div>;
    if (id === "ticket") return <div className={`sk-box ${ticket.firings.length ? "warn" : "ghost"}`}><strong>Ticket: 1 day and 3 day burn</strong><small>{fired(ticket.firings)}</small></div>;
    return <div className={`sk-box ${naiveCount ? "warn" : "ghost"}`}><strong>A plain 0.1% threshold</strong><small>{naiveCount === 0 ? "Quiet" : `Fired ${naiveCount === 1 ? "once" : `${naiveCount} times`}`}</small></div>;
  };

  return (
    <SimCard
      title="Burn the error budget"
      sub={`Interactive lab · An SLO of ${100 - BUDGET * 100}% over 30 days`}
      status={status}
      stats={[
        ["Month's budget spent", spentPct],
        ["Page alert", fired(page.firings)],
        ["Ticket alert", fired(ticket.firings)],
      ]}
      actions={
        <>
          {PRESETS.map((p) => (
            <Pill key={p.value} kind={preset === p.value ? "solid" : "outline"} onClick={() => choose(p.value)}>{p.label}</Pill>
          ))}
        </>
      }
      story={story}
      note="The rules are the ones the lesson builds, run over a simulated week, one sample a minute. Real traffic is noisier, which is why the rules need two windows each."
      more={
        <>
          <Range label="Failing requests" value={errorPercent} min={0.1} max={100} step={0.1} show={`${errorPercent}%`} onChange={(value) => { setPreset(""); setError(value); }} />
          <Range label="For" value={minutes} min={1} max={4320} step={1} show={duration(minutes)} onChange={(value) => { setPreset(""); setMinutes(value); }} />
          <h4 className="sk-subhead">Budget spent</h4>
          <Chart
            label="The share of the month's error budget spent, around the incident."
            xs={result.xs}
            series={[{ name: "Budget spent", tone: 2, values: result.spentSeries }]}
            xLabel="Hours since the incident began"
            yLabel="Budget spent"
            yMax={budgetMax}
            yTicks={[0, budgetMax / 2, budgetMax]}
            formatX={(x) => `${Number(x.toFixed(1))} h`}
            formatY={(y) => `${Number((y * 100).toFixed(1))}%`}
            bands={[incident]}
            height={200}
          />
        </>
      }
    >
      <Diagram label="The error rate feeds three alert rules; the ones that fired are lit." boxes={boxes} links={links} render={renderBox} height={240} />
      <Chart
        label="Burn rate over the last hour, around the incident, with any page marked."
        xs={result.xs}
        series={[{ name: "Burn rate, last hour", tone: 1, values: result.burnSeries }]}
        xLabel="Hours since the incident began"
        yLabel="Burn rate"
        yMax={yMax}
        yTicks={[0, yMax / 2, yMax]}
        formatX={(x) => `${Number(x.toFixed(1))} h`}
        formatY={(y) => `${Number(y.toFixed(1))}`}
        bands={[incident, ...alarms]}
        bandNames={{ alarm: "Page firing" }}
        height={220}
      />
    </SimCard>
  );
}
