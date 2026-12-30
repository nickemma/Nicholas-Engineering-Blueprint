// What each module needs to run, shown as a badge on its page and its library
// card. The site keeps this list, not the curriculum: no README is edited to
// carry it. Values come
// from the fixed list below. The catalog fails the build if a module on the
// route, or a deep dive with lessons, has no entry, or if an entry names a
// module that no longer exists.
//
// Each value was read from the module's own "Before you start" lesson and
// "What your machine needs" section; the reference runs used a laptop with
// about 8 GB for the kind and CPU model-serving labs.
import type { IconName } from "./icons.ts";

export type Hardware =
  | "any laptop"
  | "8 GB RAM + Docker"
  | "16 GB RAM + Docker"
  | "Linux with root (VM is fine)"
  | "Google Colab (free GPU)"
  | "NVIDIA GPU (rented)";

export interface RunsOn {
  needs: Hardware;
  // A part of the module that needs more than the rest, and only that part.
  optional?: { needs: Hardware; for: string };
}

export const HARDWARE_ICONS: Record<Hardware, IconName> = {
  "any laptop": "monitor",
  "8 GB RAM + Docker": "box",
  "16 GB RAM + Docker": "box",
  "Linux with root (VM is fine)": "terminal",
  "Google Colab (free GPU)": "cpu",
  "NVIDIA GPU (rented)": "cpu",
};

const laptop: RunsOn = { needs: "any laptop" };
const docker: RunsOn = { needs: "8 GB RAM + Docker" };
const root: RunsOn = { needs: "Linux with root (VM is fine)" };

export const RUNS_ON: Record<string, RunsOn> = {
  "1-foundations/01-set-up-your-machine": laptop,
  "1-foundations/02-how-the-machine-works": laptop,
  "1-foundations/03-go-from-zero": laptop,
  "1-foundations/04-python-and-the-internet-from-zero": laptop,

  "2-core/01-go-runtime-and-reliable-services": laptop,
  "2-core/02-python-runtime-and-honest-measurement": laptop,
  "2-core/03-docker-and-postgres": docker,
  "2-core/04-rust-foundations": laptop,
  "2-core/05-rust-for-systems": laptop,
  "2-core/06-linux-networking-and-profiling": root, // perf, eBPF
  "2-core/07-distributed-systems-fundamentals": laptop,
  "2-core/08-shipping-safely": docker,
  "2-core/deep-dives/a-help-desk": docker,
  "2-core/deep-dives/c-for-rust-programmers": laptop,

  "3-tracks/shared-units/kubernetes-and-delivery": docker, // kind
  "3-tracks/shared-units/aws-and-terraform": laptop, // Terraform's mock provider, no AWS account
  "3-tracks/shared-units/messaging-and-resilience": docker,
  "3-tracks/shared-units/event-streams": docker,
  "3-tracks/shared-units/caching": docker,
  "3-tracks/shared-units/tenancy-and-abuse-control": docker,

  "3-tracks/ai-infrastructure/01-ml-for-infrastructure": laptop, // CPU-only PyTorch
  "3-tracks/ai-infrastructure/02-serving-and-scaling-models": {
    needs: "8 GB RAM + Docker",
    optional: { needs: "NVIDIA GPU (rented)", for: "lesson 13" },
  },
  "3-tracks/ai-infrastructure/03-rust-inference-gateway": laptop,
  "3-tracks/ai-infrastructure/04-securing-the-ai-layer": docker,
  "3-tracks/ai-infrastructure/05-capstone-inference-gateway": docker, // llama.cpp on CPU in Docker
  "3-tracks/ai-infrastructure/06-vector-and-hybrid-search": docker, // llama.cpp on CPU in Docker
  "3-tracks/ai-infrastructure/07-capstone-hybrid-search-engine": docker, // the same server
  "3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda": {
    needs: "8 GB RAM + Docker", // every tool runs in one Docker image
    optional: { needs: "Google Colab (free GPU)", for: "lesson 13" },
  },

  "3-tracks/ml-systems/01-kernels-that-use-the-whole-gpu": {
    needs: "8 GB RAM + Docker",
    optional: { needs: "Google Colab (free GPU)", for: "lesson 08" },
  },
  "3-tracks/ml-systems/02-attention-without-the-big-matrix": {
    needs: "8 GB RAM + Docker",
    optional: { needs: "Google Colab (free GPU)", for: "lesson 07" },
  },
  "3-tracks/ml-systems/03-what-a-compiler-sees": {
    needs: "8 GB RAM + Docker",
    optional: { needs: "Google Colab (free GPU)", for: "lesson 05" },
  },
  "3-tracks/ml-systems/04-training-on-many-machines": docker, // several ranks as processes, and a slow link between containers
  "3-tracks/ml-systems/05-inside-an-inference-engine": {
    needs: "8 GB RAM + Docker",
    optional: { needs: "Google Colab (free GPU)", for: "lesson 07" },
  },
  "3-tracks/ml-systems/06-capstone-your-own-engine": {
    needs: "8 GB RAM + Docker",
    optional: { needs: "Google Colab (free GPU)", for: "lesson 04" },
  },

  "3-tracks/data-infrastructure/01-a-pipeline-that-people-rely-on": docker, // Kafka
  "3-tracks/data-infrastructure/02-columnar-storage": laptop,
  "3-tracks/data-infrastructure/03-a-query-engine": laptop,
  "3-tracks/data-infrastructure/04-tables-on-object-storage": docker, // an S3 store
  "3-tracks/data-infrastructure/05-many-machines": docker, // the lab's bucket from part 04; the workers are processes
  "3-tracks/data-infrastructure/06-a-small-data-platform": docker, // an S3 store for one check

  "3-tracks/storage-engines/01-postgres-in-depth": docker,
  "3-tracks/storage-engines/02-consensus-in-depth": laptop,
  "3-tracks/storage-engines/03-rust-storage-engine": laptop,
  "3-tracks/storage-engines/04-integrity-and-encryption": laptop,
  "3-tracks/storage-engines/05-capstone-distributed-kv-store": laptop,
  "3-tracks/storage-engines/06-reservations-and-inventory": laptop,
  "3-tracks/storage-engines/07-capstone-reservation-engine": docker, // Kafka
  "3-tracks/storage-engines/08-a-log-and-its-readers": laptop,
  "3-tracks/storage-engines/09-capstone-stream-processor": docker, // three Kafka brokers, for the comparison in lesson 06

  "3-tracks/cloud-and-network/01-networking-in-depth": root, // network namespaces, tc
  "3-tracks/cloud-and-network/02-rust-edge-proxy": docker, // the Envoy comparison
  "3-tracks/cloud-and-network/03-proxy-control-plane": root, // XDP on a veth pair
  "3-tracks/cloud-and-network/04-capstone-programmable-edge-proxy": docker, // the Envoy comparison
  "3-tracks/cloud-and-network/05-containers-from-the-kernel-up": laptop, // rootless, with systemd and cgroups v2
  "3-tracks/cloud-and-network/06-capstone-container-orchestrator": laptop, // the same

  "3-tracks/security/01-threat-modelling": docker, // Postgres and Redis
  "3-tracks/security/02-finding-bugs": laptop,
  "3-tracks/security/03-identity-and-access": docker, // Postgres, kind
  "3-tracks/security/04-detection-and-response": docker, // a small virtual machine in a container
  "3-tracks/security/05-supply-chain-and-ai-security": docker,
  "3-tracks/security/06-high-assurance": laptop,
  "3-tracks/security/07-capstone-runtime-agent": docker, // the same virtual machine
  "3-tracks/security/08-capstone-guard": docker, // two container networks
};

// Practice areas are reading, drills and small scripts: any laptop, for the
// whole area.
export const AREA_RUNS_ON: Partial<Record<string, RunsOn>> = {
  dsa: laptop,
  "system-design": laptop,
  math: laptop,
  ownership: laptop,
};

// "Runs on any laptop", and "Optional, lesson 13: NVIDIA GPU (rented)" for the
// part that needs more.
export function runsOnTags(runsOn: RunsOn): { icon: IconName; text: string; title: string }[] {
  const tags = [{ icon: HARDWARE_ICONS[runsOn.needs], text: `Runs on ${runsOn.needs}`, title: "What this module needs to run" }];
  if (runsOn.optional) {
    const part = runsOn.optional.for;
    tags.push({
      icon: HARDWARE_ICONS[runsOn.optional.needs],
      text: `Optional, ${part}: ${runsOn.optional.needs}`,
      title: `Optional: only ${part} needs this`,
    });
  }
  return tags;
}
