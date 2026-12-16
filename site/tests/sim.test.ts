import assert from "node:assert/strict";
import { test } from "node:test";
import { meanWait, simulate, type Cv2 } from "../src/sim/queue.ts";

test("the formula matches worked values", () => {
  assert.equal(meanWait(0.5, 1), 1);
  assert.equal(meanWait(0.5, 0), 0.5);
  assert.ok(Math.abs(meanWait(0.9, 1) - 9) < 1e-9);
});

for (const cv2 of [0, 0.5, 1, 4] as Cv2[]) {
  test(`the simulated queue agrees with the formula at cv2 ${cv2}`, () => {
    for (const rho of [0.3, 0.5, 0.7]) {
      const measured = simulate(rho, cv2, 2_000_000, 7).meanWait;
      const expected = meanWait(rho, cv2);
      assert.ok(Math.abs(measured - expected) / expected < 0.03, `rho ${rho}: ${measured} vs ${expected}`);
    }
  });
}

test("a seed replays the same queue", () => {
  assert.deepEqual(simulate(0.7, 1, 10_000, 3), simulate(0.7, 1, 10_000, 3));
});
