// "Break a flash-sale seat engine": three regions sell the last two seats on
// one flight. Each region's waiting room lets a buyer through to checkout
// every so often, and every checkout asks the seat engine for a seat.
//
// Two engines:
// - last-write-wins: each region sells from its own copy of the "seats sold"
//   counter and sends its new value to the others. A copy keeps whichever
//   value was written last, so two sales made at nearly the same time count
//   as one, and a region that can't hear the others never learns of theirs.
// - raft: every sale is a log entry at the leader (LOS to start with), and it
//   counts once the leader and one follower have it. A region that can't
//   reach a majority can't sell; its buyers wait and give up.
//
// The run is exact for a seed: the same parameters always give the same sale.
import { exponential, rngOf } from "./rng.ts";

export type Mode = "lww" | "raft";
export type Outcome = "confirmed" | "sold-out" | "timed-out";

export const REGIONS = ["LOS", "LHR", "JFK"] as const;
export const LOS = 0;
export const LHR = 1;
export const JFK = 2;
export const SEATS = 2; // the booking limit
// One-way network delay between the regions, in ms: about half the round trip.
export const DELAY = [
  [0, 45, 95],
  [45, 0, 38],
  [95, 38, 0],
];
export const SALE_MS = 1500; // the waiting rooms let buyers through for this long
export const GAP_MS = 140; // mean time between buyers one waiting room lets through
export const LOCAL_MS = 4; // a write to the region's own copy
export const ELECTION_MS = 300; // a follower campaigns after this long without a leader
export const CRASH_AT_MS = 150; // "Crash leader" stops LOS this far into the sale
export const GIVE_UP_MS = 1000; // a buyer's checkout times out after this long

export interface Params {
  mode: Mode;
  isolateLos: boolean;
  crashLeader: boolean;
  seed: number;
}

export interface Checkout {
  region: number;
  at: number;
  answeredAt: number;
  outcome: Outcome;
}

export type EventKind = "sale" | "refuse" | "fault" | "elect" | "sync" | "info";
export interface SaleEvent {
  at: number;
  kind: EventKind;
  text: string;
}

export interface Result {
  params: Params;
  checkouts: Checkout[];
  events: SaleEvent[];
  confirmed: number;
  confirmedBy: number[]; // per region
  refused: number; // sold out or timed out
  timedOut: number;
  slowest: number; // ms, over every checkout; a timeout counts as GIVE_UP_MS
  counter: number; // what the engine believes was sold, once the regions agree
  leaders: { from: number; region: number; term: number }[]; // raft only
  end: number;
}

const ms = (t: number) => `${Math.round(t)} ms`;

// Can a and b exchange messages? "Isolate LOS" cuts LOS off from both others.
// Cutting only LOS–LHR would change nothing: both still reach JFK.
export function linked(p: Params, a: number, b: number): boolean {
  return !(p.isolateLos && (a === LOS) !== (b === LOS));
}

export function arrivals(seed: number): { region: number; at: number }[] {
  const rng = rngOf(seed);
  const out: { region: number; at: number }[] = [];
  for (let region = 0; region < REGIONS.length; region++) {
    for (let at = exponential(rng, GAP_MS); at < SALE_MS; at += exponential(rng, GAP_MS)) out.push({ region, at });
  }
  return out.sort((x, y) => x.at - y.at || x.region - y.region);
}

function lww(p: Params): Omit<Result, "params" | "slowest" | "refused" | "timedOut" | "confirmed" | "end"> {
  const value = [0, 0, 0];
  const stamp = [-1, -1, -1];
  const confirmedBy = [0, 0, 0];
  const events: SaleEvent[] = [];
  const checkouts: Checkout[] = [];
  type Message = { at: number; to: number; from: number; value: number; stamp: number };
  const inbox: Message[] = [];
  const deliver = (until: number) => {
    inbox.sort((x, y) => x.at - y.at);
    while (inbox.length > 0 && inbox[0].at <= until) {
      const m = inbox.shift()!;
      if (m.stamp > stamp[m.to]) {
        const lost = value[m.to] >= m.value && stamp[m.to] >= 0;
        value[m.to] = m.value;
        stamp[m.to] = m.stamp;
        if (lost) {
          events.push({ at: m.at, kind: "sync", text: `${REGIONS[m.to]} hears ${REGIONS[m.from]}'s count of ${m.value} and keeps it, because it was written later. ${REGIONS[m.to]}'s own sale is no longer counted anywhere.` });
        }
      }
    }
  };
  for (const buyer of arrivals(p.seed)) {
    deliver(buyer.at);
    const r = buyer.region;
    if (value[r] < SEATS) {
      value[r] += 1;
      stamp[r] = buyer.at + r * 1e-6; // ties go to the later region
      confirmedBy[r] += 1;
      checkouts.push({ region: r, at: buyer.at, answeredAt: buyer.at + LOCAL_MS, outcome: "confirmed" });
      events.push({ at: buyer.at, kind: "sale", text: `${REGIONS[r]} confirms a ticket. Its copy now says ${value[r]} of ${SEATS} seats sold.` });
      for (let o = 0; o < REGIONS.length; o++) {
        if (o !== r && linked(p, r, o)) inbox.push({ at: buyer.at + DELAY[r][o], to: o, from: r, value: value[r], stamp: stamp[r] });
      }
    } else {
      checkouts.push({ region: r, at: buyer.at, answeredAt: buyer.at + LOCAL_MS, outcome: "sold-out" });
    }
  }
  deliver(Infinity);
  // When the cut heals, the copies swap values and keep the latest write.
  let latest = 0;
  for (let r = 1; r < REGIONS.length; r++) if (stamp[r] > stamp[latest]) latest = r;
  return { checkouts, events, confirmedBy, counter: value[latest], leaders: [] };
}

function raft(p: Params): Omit<Result, "params" | "slowest" | "refused" | "timedOut" | "confirmed" | "end"> {
  const events: SaleEvent[] = [];
  const leaders = [{ from: 0, region: LOS, term: 1 }];
  // LOS stops counting for the majority when it's cut off, or when it crashes.
  // LHR's election timer runs out first; JFK's vote comes back after one round trip.
  const losGone = Math.min(p.isolateLos ? 0 : Infinity, p.crashLeader ? CRASH_AT_MS : Infinity);
  if (p.isolateLos) events.push({ at: 0, kind: "fault", text: "LOS, the leader, is cut off from LHR and JFK. It can't reach a majority, so it can't commit a sale." });
  if (p.crashLeader) events.push({ at: CRASH_AT_MS, kind: "fault", text: p.isolateLos ? "LOS crashes. LHR and JFK can't tell the difference: they already couldn't hear it." : "LOS, the leader, crashes. Checkouts wait: nobody can commit until LHR and JFK elect a new leader." });
  if (Number.isFinite(losGone)) {
    const at = losGone + ELECTION_MS + 2 * DELAY[LHR][JFK];
    leaders.push({ from: at, region: LHR, term: 2 });
    events.push({ at, kind: "elect", text: `LHR wins the election for term 2 with JFK's vote. Two of three is a majority, so sales commit again.` });
  }
  const elected = leaders[1]?.from ?? Infinity;
  // A commit needs the leader and the nearest follower it can reach: one round trip.
  const quorumTrip = (leader: number) =>
    Math.min(...[0, 1, 2].filter((f) => f !== leader && linked(p, leader, f) && !(leader !== LOS && f === LOS && Number.isFinite(losGone))).map((f) => 2 * DELAY[leader][f]));

  type Pending = { buyer: { region: number; at: number }; leader: number; arrive: number; commit: number };
  const pending: Pending[] = [];
  const checkouts: Checkout[] = [];
  const confirmedBy = [0, 0, 0];
  const timeOut = (buyer: { region: number; at: number }) =>
    checkouts.push({ region: buyer.region, at: buyer.at, answeredAt: buyer.at + GIVE_UP_MS, outcome: "timed-out" });
  for (const buyer of arrivals(p.seed)) {
    const r = buyer.region;
    // Through LOS, if the sale commits before LOS is cut off or crashes.
    const viaLos = buyer.at + DELAY[r][LOS];
    if (linked(p, r, LOS) && viaLos + quorumTrip(LOS) <= losGone) {
      pending.push({ buyer, leader: LOS, arrive: viaLos, commit: viaLos + quorumTrip(LOS) });
      continue;
    }
    // Otherwise LOS's own buyers have nowhere to go: their region is cut off or down.
    // The others retry until LHR leads, then commit through it.
    if (r === LOS || !Number.isFinite(elected)) {
      timeOut(buyer);
      continue;
    }
    const arrive = Math.max(buyer.at, elected) + DELAY[r][LHR];
    const commit = arrive + quorumTrip(LHR);
    if (commit + DELAY[LHR][r] - buyer.at > GIVE_UP_MS) timeOut(buyer);
    else pending.push({ buyer, leader: LHR, arrive, commit });
  }
  // Entries commit in the order they reached the leader; each checks the count.
  let sold = 0;
  for (const entry of pending.sort((x, y) => x.arrive - y.arrive)) {
    const r = entry.buyer.region;
    const answeredAt = entry.commit + DELAY[entry.leader][r];
    if (sold < SEATS) {
      sold += 1;
      confirmedBy[r] += 1;
      checkouts.push({ region: r, at: entry.buyer.at, answeredAt, outcome: "confirmed" });
      events.push({ at: entry.commit, kind: "sale", text: `${REGIONS[entry.leader]} commits a sale for a buyer in ${REGIONS[r]}: seat ${sold} of ${SEATS}. The buyer waited ${ms(answeredAt - entry.buyer.at)}.` });
    } else {
      checkouts.push({ region: r, at: entry.buyer.at, answeredAt, outcome: "sold-out" });
    }
  }
  const lost = checkouts.filter((c) => c.outcome === "timed-out");
  if (lost.length > 0) {
    const first = lost.reduce((a, b) => (a.answeredAt < b.answeredAt ? a : b));
    events.push({ at: first.answeredAt, kind: "refuse", text: `A buyer in ${REGIONS[first.region]} gives up after ${ms(GIVE_UP_MS)}: no majority answered. ${lost.length} checkout${lost.length === 1 ? "" : "s"} end like this. Refusing is the price of never overselling.` });
  }
  return { checkouts, events, confirmedBy, counter: sold, leaders };
}

export function run(p: Params): Result {
  const part = p.mode === "lww" ? lww(p) : raft(p);
  const checkouts = part.checkouts.sort((a, b) => a.at - b.at);
  const confirmed = part.confirmedBy.reduce((a, b) => a + b, 0);
  const events = [{ at: 0, kind: "info" as const, text: `The sale opens: ${SEATS} seats left, and buyers in three regions reach checkout.` }, ...part.events].sort((a, b) => a.at - b.at);
  const end = Math.max(SALE_MS, ...checkouts.map((c) => c.answeredAt));
  if (p.mode === "lww") {
    events.push({
      at: end,
      kind: confirmed > SEATS ? "refuse" : "info",
      text: confirmed > SEATS
        ? `${confirmed} tickets confirmed for ${SEATS} seats.${p.isolateLos ? " When the cut heals, the copies settle on" : " The copies settle on"} the latest write: ${part.counter} sold. The counter looks right; ${confirmed - SEATS} buyer${confirmed - SEATS === 1 ? " has" : "s have"} a ticket for a seat that doesn't exist.`
        : `${confirmed} tickets for ${SEATS} seats: right this time, because no two sales happened close enough together. Run it again.`,
    });
  }
  return {
    params: p,
    checkouts,
    events,
    confirmed,
    confirmedBy: part.confirmedBy,
    refused: checkouts.filter((c) => c.outcome !== "confirmed").length,
    timedOut: checkouts.filter((c) => c.outcome === "timed-out").length,
    slowest: Math.max(0, ...checkouts.map((c) => c.answeredAt - c.at)),
    counter: part.counter,
    leaders: part.leaders,
    end,
  };
}
