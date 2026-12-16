// The three roles a Raft node moves between, as a state machine. It is the
// diagram from Core 07 lesson 02 written as code:
//
//   follower --timeout--> candidate --majority of votes--> leader
//       ^                     |                               |
//       +---------- higher term or valid heartbeat ----------+
//
// The simulation asks this machine for every role change, so a change the
// diagram doesn't allow (a follower jumping straight to leader, say) throws
// instead of quietly happening.
import { setup, transition } from "xstate";

export type Role = "follower" | "candidate" | "leader";

export type RoleEvent =
  | { type: "TIMEOUT" } // the election timer ran out
  | { type: "MAJORITY" } // a majority voted for this candidate
  | { type: "HIGHER_TERM" } // a message carried a newer term
  | { type: "HEARTBEAT" } // a valid leader for this term was heard
  | { type: "CRASH" }; // the process stopped; it restarts as a follower

export const roleMachine = setup({
  types: { events: {} as RoleEvent },
}).createMachine({
  id: "raft-role",
  initial: "follower",
  on: { CRASH: ".follower" },
  states: {
    follower: {
      on: { TIMEOUT: "candidate", HIGHER_TERM: "follower", HEARTBEAT: "follower" },
    },
    candidate: {
      on: { TIMEOUT: "candidate", MAJORITY: "leader", HIGHER_TERM: "follower", HEARTBEAT: "follower" },
    },
    leader: {
      on: { HIGHER_TERM: "follower" },
    },
  },
});

const snapshots = new Map<Role, ReturnType<typeof roleMachine.resolveState>>();

function snapshotOf(role: Role) {
  let snapshot = snapshots.get(role);
  if (!snapshot) {
    snapshot = roleMachine.resolveState({ value: role });
    snapshots.set(role, snapshot);
  }
  return snapshot;
}

export function canChange(role: Role, event: RoleEvent["type"]): boolean {
  return snapshotOf(role).can({ type: event } as RoleEvent);
}

export function nextRole(role: Role, event: RoleEvent["type"]): Role {
  const snapshot = snapshotOf(role);
  if (!snapshot.can({ type: event } as RoleEvent)) {
    throw new Error(`a ${role} cannot handle ${event}`);
  }
  const [next] = transition(roleMachine, snapshot, { type: event } as RoleEvent);
  return next.value as Role;
}
