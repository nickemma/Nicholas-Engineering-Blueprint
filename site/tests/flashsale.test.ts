import assert from "node:assert/strict";
import { test } from "node:test";
import { JFK, LHR, LOS, SEATS, linked, run, type Params } from "../src/sim/flashsale.ts";

const SEEDS = Array.from({ length: 100 }, (_, i) => i + 1);
const params = (mode: Params["mode"], isolateLos: boolean, crashLeader: boolean, seed: number): Params => ({ mode, isolateLos, crashLeader, seed });

test("a seed replays the same sale", () => {
  for (const mode of ["lww", "raft"] as const) {
    assert.deepEqual(run(params(mode, true, true, 9)), run(params(mode, true, true, 9)));
  }
});

test("a Raft quorum never confirms more tickets than seats, whatever fails", () => {
  for (const seed of SEEDS) {
    for (const isolate of [false, true]) {
      for (const crash of [false, true]) {
        const r = run(params("raft", isolate, crash, seed));
        assert.equal(r.confirmed, SEATS, `seed ${seed}, isolate ${isolate}, crash ${crash}`);
      }
    }
  }
});

test("last-write-wins with LOS cut off always oversells", () => {
  for (const seed of SEEDS) {
    const r = run(params("lww", true, false, seed));
    assert.ok(r.confirmed > SEATS, `seed ${seed}: ${r.confirmed}`);
    assert.ok(r.confirmedBy[LOS] >= 1 && r.confirmedBy[LHR] + r.confirmedBy[JFK] >= 1, `seed ${seed}: both sides sell`);
  }
});

test("the default sale is right until LOS is cut off, and the healed counter hides the oversell", () => {
  const fine = run(params("lww", false, false, 2));
  assert.equal(fine.confirmed, SEATS);
  const cut = run(params("lww", true, false, 2));
  assert.ok(cut.confirmed > SEATS);
  assert.equal(cut.counter, SEATS);
});

test("with LOS cut off, its buyers give up and the majority keeps selling", () => {
  for (const seed of SEEDS) {
    const r = run(params("raft", true, false, seed));
    const los = r.checkouts.filter((c) => c.region === LOS);
    assert.ok(los.every((c) => c.outcome === "timed-out"), `seed ${seed}`);
    assert.ok(r.checkouts.some((c) => c.region !== LOS && c.outcome === "confirmed"), `seed ${seed}`);
    assert.equal(r.leaders.at(-1)!.region, LHR);
  }
});

test("a quorum pays in latency", () => {
  for (const seed of SEEDS.slice(0, 20)) {
    assert.ok(run(params("raft", false, false, seed)).slowest > run(params("lww", false, false, seed)).slowest * 10);
  }
});

test("isolating LOS cuts it off from both regions and leaves LHR–JFK up", () => {
  const p = params("raft", true, false, 1);
  assert.equal(linked(p, LOS, LHR), false);
  assert.equal(linked(p, LOS, JFK), false);
  assert.equal(linked(p, LHR, JFK), true);
});
