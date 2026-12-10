# Kubernetes and delivery · Evidence

The live capture used kind v0.33.0 with Kubernetes v1.37.0 on a local Docker daemon. The lab images and signatures were stored in the loopback registry. The Prometheus rule fixture used v3.15.0.

| Check | Capture |
|---|---|
| Readiness, peer identity, scaling, and trace propagation | [Go tests](unit-tests.txt) |
| Chart rendering and promotion failure control | [Offline gate](replay-gate.txt) |
| Signed image and SPDX inventory validation | [Release verification](release.txt) |
| Alert transitions by track | [Prometheus rule tests](rules.txt) |
| Client path, canary, alert, rollback, voter claim, network enforcement, and the cluster-loss drill's RPO and RTO | [Live kind gate](cluster-gate.txt) |
| The review written from lesson 11's drill | [Recovery review](recovery-review.md) |
| Every lesson's commands and output, run in order on a fresh cluster: lessons 01 to 10 on 2026-12-06 (`l04b` is the second half of lesson 04), lesson 11 on 2026-12-10 | [Lesson sessions](lessons/) |
