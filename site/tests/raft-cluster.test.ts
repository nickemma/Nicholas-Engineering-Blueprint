import assert from "node:assert/strict";
import test from "node:test";
import {
  advance,
  committedWrites,
  createCluster,
  crash,
  currentLeader,
  cutOff,
  cutOffLeader,
  heal,
  leaders,
  narrate,
  restart,
  statusOf,
  write,
  type Cluster,
} from "../src/sim/raft-cluster.ts";
import { canChange, nextRole } from "../src/sim/raft-roles.ts";
import { next, rngOf } from "../src/sim/rng.ts";

const SIZES = [3, 5];

function committedPrefixesAgree(cluster: Cluster) {
  for (const a of cluster.nodes) {
    for (const b of cluster.nodes) {
      const upTo = Math.min(a.commitIndex, b.commitIndex);
      assert.deepEqual(a.log.slice(0, upTo), b.log.slice(0, upTo), `${a.id} and ${b.id} disagree below ${upTo}`);
    }
  }
}

test("the role machine allows the lesson's diagram and nothing else", () => {
  assert.equal(nextRole("follower", "TIMEOUT"), "candidate");
  assert.equal(nextRole("candidate", "MAJORITY"), "leader");
  assert.equal(nextRole("candidate", "TIMEOUT"), "candidate");
  assert.equal(nextRole("leader", "HIGHER_TERM"), "follower");
  assert.equal(nextRole("candidate", "HEARTBEAT"), "follower");
  assert.equal(nextRole("leader", "CRASH"), "follower");
  assert.equal(canChange("follower", "MAJORITY"), false);
  assert.equal(canChange("leader", "TIMEOUT"), false);
  assert.equal(canChange("leader", "HEARTBEAT"), false);
  assert.throws(() => nextRole("follower", "MAJORITY"));
});

test("a cluster with randomised timeouts elects one leader", () => {
  for (const nodes of SIZES) {
    for (let seed = 1; seed <= 200; seed++) {
      const cluster = createCluster({ nodes, seed });
      advance(cluster, 2000);
      assert.equal(leaders(cluster).length, 1, `${nodes} nodes, seed ${seed}`);
      assert.equal(statusOf(cluster), "operational");
      assert.deepEqual(cluster.violations, []);
    }
  }
});

test("identical timeouts split the vote forever", () => {
  const cluster = createCluster({ nodes: 3, seed: 1, randomised: false });
  advance(cluster, 5000);
  assert.equal(currentLeader(cluster), null);
  assert.ok(cluster.nodes.every((node) => node.term > 10));
});

test("a write commits once a majority holds it", () => {
  for (const nodes of SIZES) {
    const cluster = createCluster({ nodes, seed: 3 });
    advance(cluster, 2000);
    assert.ok(write(cluster));
    assert.equal(committedWrites(cluster), 0, "not before replication");
    advance(cluster, 2200);
    assert.equal(committedWrites(cluster), 1);
    advance(cluster, 2400);
    for (const node of cluster.nodes) {
      assert.equal(node.commitIndex, 1, `node ${node.id} learns of the commit`);
      assert.deepEqual(node.log, [{ term: currentLeader(cluster)!.term, value: "x=1" }]);
    }
  }
});

test("with no leader a write is refused", () => {
  const cluster = createCluster({ nodes: 3, seed: 4 });
  assert.equal(write(cluster), false);
  assert.equal(cluster.rejected, 1);
});

test("a crashed leader is replaced, keeps its log, and steps down when it returns", () => {
  const cluster = createCluster({ nodes: 3, seed: 5 });
  advance(cluster, 2000);
  write(cluster);
  advance(cluster, 2300);
  const old = currentLeader(cluster)!;
  crash(cluster, old.id);
  assert.equal(statusOf(cluster), "electing");
  advance(cluster, 4000);
  const replacement = currentLeader(cluster)!;
  assert.notEqual(replacement.id, old.id);
  assert.ok(replacement.term > old.term);
  assert.equal(replacement.log.length, 1, "the committed write survives the failover");
  restart(cluster, old.id);
  advance(cluster, 6000);
  assert.equal(cluster.nodes[old.id].role, "follower");
  assert.equal(cluster.nodes[old.id].term, replacement.term);
});

test("losing a majority stops the cluster", () => {
  const cluster = createCluster({ nodes: 5, seed: 6 });
  advance(cluster, 2000);
  for (const id of [0, 1, 2]) crash(cluster, id);
  advance(cluster, 6000);
  assert.equal(statusOf(cluster), "no-quorum");
  assert.match(narrate(cluster), /majority/);
  const before = committedWrites(cluster);
  write(cluster);
  advance(cluster, 8000);
  assert.equal(committedWrites(cluster), before);
});

test("a leader cut off from the majority can't commit, and its writes are dropped on healing", () => {
  for (const nodes of SIZES) {
    for (let seed = 1; seed <= 50; seed++) {
      const cluster = createCluster({ nodes, seed });
      advance(cluster, 2000);
      const old = currentLeader(cluster)!;
      cutOffLeader(cluster);
      write(cluster, old.id);
      advance(cluster, 5000);
      assert.equal(committedWrites(cluster), 0, `${nodes}/${seed}: the minority commits nothing`);
      const fresh = leaders(cluster).find((node) => node.id !== old.id)!;
      assert.ok(fresh, `${nodes}/${seed}: the majority elects a new leader`);
      assert.equal(leaders(cluster).length, 2, "the old leader still thinks it leads");
      assert.match(narrate(cluster), /can't reach a majority/);
      write(cluster, fresh.id);
      advance(cluster, 5500);
      assert.equal(committedWrites(cluster), 1, `${nodes}/${seed}: the majority commits`);
      heal(cluster);
      advance(cluster, 8000);
      assert.equal(leaders(cluster).length, 1);
      for (const node of cluster.nodes) {
        assert.deepEqual(node.log.map((entry) => entry.value), ["x=2"], `${nodes}/${seed}: node ${node.id}`);
      }
      assert.deepEqual(cluster.violations, []);
    }
  }
});

test("chaos never breaks safety, and a healed cluster recovers and commits", () => {
  for (const nodes of SIZES) {
    for (let seed = 1; seed <= 200; seed++) {
      const cluster = createCluster({ nodes, seed });
      const rng = rngOf(seed * 31);
      let now = 0;
      for (let round = 0; round < 40; round++) {
        now += 50 + next(rng) * 400;
        advance(cluster, now);
        const id = Math.floor(next(rng) * nodes);
        const action = next(rng);
        if (action < 0.25) {
          if (cluster.nodes[id].alive) crash(cluster, id);
          else restart(cluster, id);
        } else if (action < 0.35) {
          if (cluster.cutOff) heal(cluster);
          else cutOff(cluster, [id]);
        } else if (action < 0.75) {
          const all = leaders(cluster);
          if (all.length > 0) write(cluster, all[Math.floor(next(rng) * all.length)].id);
        }
        committedPrefixesAgree(cluster);
      }
      assert.deepEqual(cluster.violations, [], `${nodes}/${seed}`);
      for (const node of cluster.nodes) restart(cluster, node.id);
      heal(cluster);
      advance(cluster, now + 4000);
      assert.equal(leaders(cluster).length, 1, `${nodes}/${seed}`);
      const before = committedWrites(cluster);
      write(cluster);
      const value = `x=${cluster.writes}`;
      advance(cluster, now + 6000);
      // Older uncommitted entries may commit along with it, so count at least one.
      assert.ok(committedWrites(cluster) >= before + 1, `${nodes}/${seed}: a write commits after recovery`);
      assert.ok([...cluster.committed.values()].some((entry) => entry.value === value), `${nodes}/${seed}: ${value} committed`);
      committedPrefixesAgree(cluster);
      assert.deepEqual(cluster.violations, [], `${nodes}/${seed}`);
    }
  }
});

test("a run replays exactly from its seed", () => {
  const run = () => {
    const cluster = createCluster({ nodes: 5, seed: 9 });
    advance(cluster, 1500);
    write(cluster);
    cutOffLeader(cluster);
    advance(cluster, 4000);
    return cluster.events.map((event) => `${event.at.toFixed(3)} ${event.text}`);
  };
  assert.deepEqual(run(), run());
});
