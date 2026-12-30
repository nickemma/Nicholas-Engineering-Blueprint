// Where each simulation appears. The site decides this, not the lessons: a
// lesson's .md file is never edited to place a simulation. Each entry puts a
// simulation at the end of the named "## " section of one page (a lesson or a
// guide). The build fails if the page or the section is missing, so a renamed
// heading is caught instead of silently dropping the simulation.
export type SimName =
  | "raft"
  | "queue"
  | "disk"
  | "retry-storm"
  | "rollout"
  | "control-loop"
  | "burn-rate"
  | "agent"
  | "audit-log"
  | "drift"
  | "anomaly"
  | "flash-sale";

export interface Placement {
  after: string; // the text of the "## " heading the simulation follows
  sim: SimName;
  props?: Record<string, string>;
}

export const PLACEMENTS: Record<string, Placement[]> = {
  "2-core/07-distributed-systems-fundamentals/lessons/02-elect-a-leader-with-a-quorum.md": [
    { after: "The mental model", sim: "raft", props: { nodes: "3" } },
  ],
  "2-core/07-distributed-systems-fundamentals/lessons/03-replicate-and-repair-a-log.md": [
    { after: "The mental model", sim: "raft", props: { nodes: "3", details: "true" } },
  ],
  "2-core/07-distributed-systems-fundamentals/lessons/04-decide-what-is-committed.md": [
    { after: "The mental model", sim: "raft", props: { nodes: "5", details: "true" } },
  ],
  "math/01-queueing/README.md": [{ after: "Why latency explodes", sim: "queue" }],
  "2-core/04-rust-foundations/lessons/08-recover-a-torn-tail-and-refuse-corruption.md": [{ after: "The mental model", sim: "disk" }],
  "3-tracks/shared-units/messaging-and-resilience/lessons/04-bound-retries-and-route-dead-letters.md": [{ after: "The mental model", sim: "retry-storm" }],
  "3-tracks/shared-units/kubernetes-and-delivery/lessons/05-roll-out-a-canary-with-helm.md": [{ after: "The mental model", sim: "rollout" }],
  "3-tracks/shared-units/kubernetes-and-delivery/lessons/08-alert-on-budget-burn.md": [{ after: "The mental model", sim: "burn-rate" }],
  "3-tracks/shared-units/kubernetes-and-delivery/lessons/09-reconcile-worker-replicas-against-backlog.md": [{ after: "The mental model", sim: "control-loop" }],
  "3-tracks/ai-infrastructure/04-securing-the-ai-layer/lessons/06-direct-prompt-injection.md": [{ after: "Attack", sim: "agent", props: { source: "direct" } }],
  "3-tracks/ai-infrastructure/04-securing-the-ai-layer/lessons/07-indirect-injection-and-approval-for-side-effects.md": [{ after: "Attack again", sim: "agent", props: { source: "indirect" } }],
  "3-tracks/storage-engines/04-integrity-and-encryption/lessons/04-check-a-signed-merkle-root.md": [{ after: "The mental model", sim: "audit-log" }],
  "3-tracks/ai-infrastructure/01-ml-for-infrastructure/lessons/07-test-scheduling-utility-and-input-drift.md": [{ after: "The mental model", sim: "drift" }],
  "3-tracks/ai-infrastructure/deep-dives/aiops.md": [{ after: "Compare two detectors", sim: "anomaly" }],
};
