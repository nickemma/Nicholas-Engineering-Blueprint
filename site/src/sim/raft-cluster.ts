// A small Raft cluster: leader election and log replication, with crashes and
// a network split. Pure and seeded, so a run replays exactly and the tests can
// throw hundreds of random failures at it. Times are in milliseconds.
//
// Simplified on purpose: no snapshots, no membership changes, no client
// sessions, and a follower that rejects an append backs off one entry at a
// time. The safety rules are the real ones: one vote per term, a majority to
// win, the up-to-date check on votes, the log-matching check on appends, and a
// leader only counts replicas of an entry from its own term towards commit.
import { nextRole, type Role, type RoleEvent } from "./raft-roles.ts";
import { between, rngOf, type Rng } from "./rng.ts";

export type { Role } from "./raft-roles.ts";

export const HEARTBEAT = 50;
export const TIMEOUT_LOW = 150;
export const TIMEOUT_HIGH = 300;
const LATENCY_LOW = 10;
const LATENCY_HIGH = 20;
const FIXED_TIMEOUT = 200;
const FIXED_LATENCY = 15;
const KEPT_EVENTS = 60;

export interface Entry {
  term: number;
  value: string;
}

export interface ClusterNode {
  id: number;
  role: Role;
  // Durable: these survive a crash, which is why they must be written to disk.
  term: number;
  votedFor: number | null;
  log: Entry[];
  // Volatile: lost on a crash.
  commitIndex: number;
  alive: boolean;
  deadline: number; // when the election timer fires
  startedWaiting: number;
  nextBeat: number; // when a leader next sends heartbeats
  votes: Set<number>;
  nextIndex: number[];
  matchIndex: number[];
}

export type MessageType = "vote-request" | "vote-reply" | "append" | "append-reply";

export interface Message {
  from: number;
  to: number;
  type: MessageType;
  term: number;
  sentAt: number;
  deliverAt: number;
  // vote-request
  lastLogIndex?: number;
  lastLogTerm?: number;
  // vote-reply and append-reply
  granted?: boolean;
  // append
  prevIndex?: number;
  prevTerm?: number;
  entries?: Entry[];
  leaderCommit?: number;
  // append-reply
  matchIndex?: number;
}

export interface LogEvent {
  at: number;
  text: string;
  kind: "election" | "leader" | "write" | "commit" | "fault" | "info";
}

export interface ClusterOptions {
  nodes?: number;
  seed?: number;
  randomised?: boolean;
}

export interface Cluster {
  size: number;
  majority: number;
  now: number;
  rng: Rng;
  randomised: boolean;
  // Nodes on the minority side of a split, or null while the network is whole.
  cutOff: Set<number> | null;
  nodes: ClusterNode[];
  messages: Message[];
  events: LogEvent[];
  writes: number;
  rejected: number;
  leaderOfTerm: Map<number, number>;
  voteOfTerm: Map<string, number>;
  committed: Map<number, Entry>; // every index any node has committed, and what
  violations: string[];
}

export const nameOf = (id: number) => "ABCDE"[id];

function note(cluster: Cluster, kind: LogEvent["kind"], text: string) {
  cluster.events.unshift({ at: cluster.now, text, kind });
  cluster.events.length = Math.min(cluster.events.length, KEPT_EVENTS);
}

function change(node: ClusterNode, event: RoleEvent["type"]) {
  node.role = nextRole(node.role, event);
}

const lastIndex = (node: ClusterNode) => node.log.length;
const lastTerm = (node: ClusterNode) => node.log.at(-1)?.term ?? 0;
const termAt = (node: ClusterNode, index: number) => (index === 0 ? 0 : node.log[index - 1]?.term ?? -1);

export function canReach(cluster: Cluster, from: number, to: number): boolean {
  if (!cluster.cutOff) return true;
  return cluster.cutOff.has(from) === cluster.cutOff.has(to);
}

function resetTimer(cluster: Cluster, node: ClusterNode) {
  const span = cluster.randomised ? between(cluster.rng, TIMEOUT_LOW, TIMEOUT_HIGH) : FIXED_TIMEOUT;
  node.startedWaiting = cluster.now;
  node.deadline = cluster.now + span;
}

function send(cluster: Cluster, message: Omit<Message, "sentAt" | "deliverAt">) {
  const latency = cluster.randomised ? between(cluster.rng, LATENCY_LOW, LATENCY_HIGH) : FIXED_LATENCY;
  cluster.messages.push({ ...message, sentAt: cluster.now, deliverAt: cluster.now + latency });
}

export function createCluster({ nodes = 3, seed = 42, randomised = true }: ClusterOptions = {}): Cluster {
  if (nodes < 1 || nodes > 5) throw new Error("a cluster has 1 to 5 nodes");
  const cluster: Cluster = {
    size: nodes,
    majority: Math.floor(nodes / 2) + 1,
    now: 0,
    rng: rngOf(seed),
    randomised,
    cutOff: null,
    nodes: [],
    messages: [],
    events: [],
    writes: 0,
    rejected: 0,
    leaderOfTerm: new Map(),
    voteOfTerm: new Map(),
    committed: new Map(),
    violations: [],
  };
  for (let id = 0; id < nodes; id++) {
    const node: ClusterNode = {
      id,
      role: "follower",
      term: 0,
      votedFor: null,
      log: [],
      commitIndex: 0,
      alive: true,
      deadline: 0,
      startedWaiting: 0,
      nextBeat: Infinity,
      votes: new Set(),
      nextIndex: new Array(nodes).fill(1),
      matchIndex: new Array(nodes).fill(0),
    };
    resetTimer(cluster, node);
    cluster.nodes.push(node);
  }
  return cluster;
}

function stepDown(cluster: Cluster, node: ClusterNode, term: number) {
  if (node.role === "leader") {
    note(cluster, "leader", `${nameOf(node.id)} sees term ${term} and steps down`);
    resetTimer(cluster, node); // a leader's election timer isn't running
  }
  change(node, "HIGHER_TERM");
  node.term = term;
  node.votedFor = null;
  node.nextBeat = Infinity;
  node.votes.clear();
}

function recordVote(cluster: Cluster, voter: ClusterNode, candidate: number) {
  const key = `${voter.id}:${voter.term}`;
  const earlier = cluster.voteOfTerm.get(key);
  if (earlier !== undefined && earlier !== candidate) {
    cluster.violations.push(`${nameOf(voter.id)} voted twice in term ${voter.term}`);
  }
  cluster.voteOfTerm.set(key, candidate);
}

// Append to one follower whatever it is missing, or an empty heartbeat.
function replicateTo(cluster: Cluster, leader: ClusterNode, peer: number) {
  const prevIndex = leader.nextIndex[peer] - 1;
  send(cluster, {
    from: leader.id,
    to: peer,
    type: "append",
    term: leader.term,
    prevIndex,
    prevTerm: termAt(leader, prevIndex),
    entries: leader.log.slice(prevIndex),
    leaderCommit: leader.commitIndex,
  });
}

function heartbeat(cluster: Cluster, leader: ClusterNode) {
  leader.nextBeat = cluster.now + HEARTBEAT;
  for (const node of cluster.nodes) if (node.id !== leader.id) replicateTo(cluster, leader, node.id);
}

function becomeLeader(cluster: Cluster, node: ClusterNode) {
  const earlier = cluster.leaderOfTerm.get(node.term);
  if (earlier !== undefined && earlier !== node.id) {
    cluster.violations.push(`two leaders in term ${node.term}`);
  }
  cluster.leaderOfTerm.set(node.term, node.id);
  change(node, "MAJORITY");
  node.deadline = Infinity;
  node.nextIndex.fill(lastIndex(node) + 1);
  node.matchIndex.fill(0);
  node.matchIndex[node.id] = lastIndex(node);
  note(cluster, "leader", `${nameOf(node.id)} wins term ${node.term} with ${node.votes.size} of ${cluster.size} votes`);
  heartbeat(cluster, node);
}

function startElection(cluster: Cluster, node: ClusterNode) {
  change(node, "TIMEOUT");
  node.term += 1;
  node.votedFor = node.id;
  recordVote(cluster, node, node.id);
  node.votes = new Set([node.id]);
  resetTimer(cluster, node);
  note(cluster, "election", `${nameOf(node.id)} timed out: candidate in term ${node.term}`);
  if (node.votes.size >= cluster.majority) {
    becomeLeader(cluster, node); // a cluster of one
    return;
  }
  for (const peer of cluster.nodes) {
    if (peer.id === node.id) continue;
    send(cluster, {
      from: node.id,
      to: peer.id,
      type: "vote-request",
      term: node.term,
      lastLogIndex: lastIndex(node),
      lastLogTerm: lastTerm(node),
    });
  }
}

function setCommit(cluster: Cluster, node: ClusterNode, index: number) {
  if (index <= node.commitIndex) return;
  for (let i = node.commitIndex + 1; i <= index; i++) {
    const entry = node.log[i - 1];
    const earlier = cluster.committed.get(i);
    if (earlier && (earlier.term !== entry.term || earlier.value !== entry.value)) {
      cluster.violations.push(`index ${i} committed as both ${earlier.value} and ${entry.value}`);
    }
    if (!earlier) {
      cluster.committed.set(i, entry);
      note(cluster, "commit", `${entry.value} committed at index ${i}: a majority has it`);
    }
  }
  node.commitIndex = index;
}

// A leader commits the highest index a majority holds, but only by counting
// an entry from its own term. Earlier entries commit along with it.
function advanceCommit(cluster: Cluster, leader: ClusterNode) {
  for (let index = lastIndex(leader); index > leader.commitIndex; index--) {
    if (termAt(leader, index) !== leader.term) break;
    const holders = leader.matchIndex.filter((match) => match >= index).length;
    if (holders >= cluster.majority) {
      setCommit(cluster, leader, index);
      return;
    }
  }
}

function deliver(cluster: Cluster, message: Message) {
  const node = cluster.nodes[message.to];
  if (!node.alive || !canReach(cluster, message.from, message.to)) return;
  if (message.term > node.term) stepDown(cluster, node, message.term);

  switch (message.type) {
    case "vote-request": {
      const upToDate =
        message.lastLogTerm! > lastTerm(node) ||
        (message.lastLogTerm === lastTerm(node) && message.lastLogIndex! >= lastIndex(node));
      const granted =
        message.term === node.term && (node.votedFor === null || node.votedFor === message.from) && upToDate;
      if (granted) {
        node.votedFor = message.from;
        recordVote(cluster, node, message.from);
        resetTimer(cluster, node);
      }
      send(cluster, { from: node.id, to: message.from, type: "vote-reply", term: node.term, granted });
      return;
    }
    case "vote-reply":
      if (node.role === "candidate" && message.term === node.term && message.granted) {
        node.votes.add(message.from);
        if (node.votes.size >= cluster.majority) becomeLeader(cluster, node);
      }
      return;
    case "append": {
      if (message.term < node.term) {
        send(cluster, { from: node.id, to: message.from, type: "append-reply", term: node.term, granted: false, matchIndex: 0 });
        return;
      }
      if (node.role === "candidate") change(node, "HEARTBEAT");
      resetTimer(cluster, node);
      const prevIndex = message.prevIndex!;
      if (prevIndex > lastIndex(node) || termAt(node, prevIndex) !== message.prevTerm) {
        send(cluster, { from: node.id, to: message.from, type: "append-reply", term: node.term, granted: false, matchIndex: 0 });
        return;
      }
      message.entries!.forEach((entry, k) => {
        const index = prevIndex + 1 + k;
        if (termAt(node, index) !== entry.term) {
          if (index <= lastIndex(node)) note(cluster, "fault", `${nameOf(node.id)} drops ${node.log.length - index + 1} uncommitted entr${node.log.length - index + 1 === 1 ? "y" : "ies"} from index ${index}`);
          node.log.length = index - 1;
          node.log.push(entry);
        }
      });
      const match = prevIndex + message.entries!.length;
      setCommit(cluster, node, Math.min(message.leaderCommit!, match));
      send(cluster, { from: node.id, to: message.from, type: "append-reply", term: node.term, granted: true, matchIndex: match });
      return;
    }
    case "append-reply":
      if (node.role !== "leader" || message.term !== node.term) return;
      if (message.granted) {
        node.matchIndex[message.from] = Math.max(node.matchIndex[message.from], message.matchIndex!);
        node.nextIndex[message.from] = node.matchIndex[message.from] + 1;
        advanceCommit(cluster, node);
      } else {
        node.nextIndex[message.from] = Math.max(1, node.nextIndex[message.from] - 1);
      }
      return;
  }
}

const dueOf = (node: ClusterNode) => Math.min(node.deadline, node.nextBeat);

// Run every event up to the given time, in order. Ties go to messages first,
// then to nodes by id, so a run replays exactly.
export function advance(cluster: Cluster, until: number) {
  for (;;) {
    let nextMessage = -1;
    let at = Infinity;
    cluster.messages.forEach((message, i) => {
      if (message.deliverAt < at) {
        at = message.deliverAt;
        nextMessage = i;
      }
    });
    let nextNode: ClusterNode | null = null;
    for (const node of cluster.nodes) {
      if (node.alive && (!nextNode || dueOf(node) < dueOf(nextNode))) nextNode = node;
    }
    const nodeDue = nextNode ? dueOf(nextNode) : Infinity;
    if (Math.min(at, nodeDue) > until) break;
    cluster.now = Math.min(at, nodeDue);
    if (nextNode && nodeDue < at) {
      if (nextNode.role === "leader") heartbeat(cluster, nextNode);
      else startElection(cluster, nextNode);
    } else {
      const [message] = cluster.messages.splice(nextMessage, 1);
      deliver(cluster, message);
    }
  }
  cluster.now = until;
}

// Live nodes that believe they lead, newest term first. During a split there
// can be two: an old leader cut off from the majority, and a new one.
export function leaders(cluster: Cluster): ClusterNode[] {
  return cluster.nodes
    .filter((node) => node.alive && node.role === "leader")
    .sort((left, right) => right.term - left.term);
}

export function currentLeader(cluster: Cluster): ClusterNode | null {
  return leaders(cluster)[0] ?? null;
}

// How many live nodes this one can talk to, itself included.
export function reachable(cluster: Cluster, id: number): number {
  return cluster.nodes.filter((node) => node.alive && canReach(cluster, id, node.id)).length;
}

// A client write, sent to the node that believes it leads.
export function write(cluster: Cluster, leaderId?: number): boolean {
  const leader = leaderId === undefined ? currentLeader(cluster) : cluster.nodes[leaderId];
  if (!leader || !leader.alive || leader.role !== "leader") {
    cluster.rejected += 1;
    note(cluster, "fault", "Write refused: no leader to take it. The client must retry");
    return false;
  }
  cluster.writes += 1;
  const entry = { term: leader.term, value: `x=${cluster.writes}` };
  leader.log.push(entry);
  leader.matchIndex[leader.id] = lastIndex(leader);
  note(cluster, "write", `${nameOf(leader.id)} appends ${entry.value} at index ${lastIndex(leader)} in term ${leader.term}`);
  advanceCommit(cluster, leader); // a cluster of one commits at once
  heartbeat(cluster, leader);
  return true;
}

export function crash(cluster: Cluster, id: number) {
  const node = cluster.nodes[id];
  if (!node.alive) return;
  node.alive = false;
  change(node, "CRASH");
  node.votes.clear();
  node.nextBeat = Infinity;
  node.commitIndex = 0;
  note(cluster, "fault", `${nameOf(id)} crashed`);
}

// A restart keeps the term, the vote and the log, which is why they must be
// on disk. It forgets what it knew was committed until a leader tells it.
export function restart(cluster: Cluster, id: number) {
  const node = cluster.nodes[id];
  if (node.alive) return;
  node.alive = true;
  resetTimer(cluster, node);
  note(cluster, "info", `${nameOf(id)} restarted in term ${node.term} with ${node.log.length} entries`);
}

// Split the network so the given nodes can only talk among themselves.
export function cutOff(cluster: Cluster, minority: number[]) {
  cluster.cutOff = new Set(minority);
  const names = (inside: boolean) =>
    cluster.nodes.filter((node) => cluster.cutOff!.has(node.id) === inside).map((node) => nameOf(node.id)).join(" ");
  note(cluster, "fault", `Network split: ${names(true)} | ${names(false)}`);
}

// The usual experiment: cut the leader off with fewer than a majority.
export function cutOffLeader(cluster: Cluster) {
  const leader = currentLeader(cluster);
  const first = leader ? leader.id : 0;
  const minority = [first];
  for (let id = 0; minority.length < cluster.majority - 1; id++) if (id !== first) minority.push(id);
  cutOff(cluster, minority);
}

export function heal(cluster: Cluster) {
  cluster.cutOff = null;
  note(cluster, "info", "Network healed");
}

export type Status = "operational" | "electing" | "no-quorum";

export function statusOf(cluster: Cluster): Status {
  const best = Math.max(0, ...cluster.nodes.filter((node) => node.alive).map((node) => reachable(cluster, node.id)));
  if (best < cluster.majority) return "no-quorum";
  const leader = leaders(cluster).find((node) => reachable(cluster, node.id) >= cluster.majority);
  return leader ? "operational" : "electing";
}

export function committedWrites(cluster: Cluster): number {
  return cluster.committed.size;
}

// One plain sentence about what is going on right now.
export function narrate(cluster: Cluster): string {
  if (cluster.violations.length > 0) return `Safety broken: ${cluster.violations[0]}.`;
  const status = statusOf(cluster);
  const all = leaders(cluster);
  const need = `${cluster.majority} of ${cluster.size}`;
  if (status === "no-quorum") {
    const best = Math.max(0, ...cluster.nodes.filter((node) => node.alive).map((node) => reachable(cluster, node.id)));
    return `No group of nodes that can reach each other has a majority (best: ${best}, needed: ${need}). Nothing can be elected or committed; Raft stops rather than risk two answers.`;
  }
  if (all.length > 1) {
    const [real, stale] = [all[0], all[all.length - 1]];
    return `${nameOf(stale.id)} still thinks it leads term ${stale.term}, but it can't reach a majority, so its writes can't commit. ${nameOf(real.id)} leads term ${real.term} on the majority side.`;
  }
  const leader = all[0];
  if (leader && status === "operational") {
    if (lastIndex(leader) > leader.commitIndex) {
      const waiting = leader.log[leader.commitIndex];
      return waiting.term === leader.term
        ? `${nameOf(leader.id)} has ${leader.log[lastIndex(leader) - 1].value} in its log. It commits once ${need} nodes hold it.`
        : `Entries from older terms wait until ${nameOf(leader.id)} commits an entry from its own term ${leader.term}. Send a write.`;
    }
    return `${nameOf(leader.id)} leads term ${leader.term}. Its heartbeats keep the followers' election timers from running out.`;
  }
  if (leader) {
    return `${nameOf(leader.id)} thinks it leads term ${leader.term}, but it can't reach ${need} nodes, so the others will elect someone else.`;
  }
  const candidate = cluster.nodes.find((node) => node.alive && node.role === "candidate");
  if (candidate) {
    return `${nameOf(candidate.id)}'s timer ran out, so it is a candidate in term ${candidate.term} asking for votes. It needs ${need}.`;
  }
  return `No leader yet. The first election timer to run out starts an election.`;
}
