# Coming soon

Tracks planned after the first three. Each one builds on the same core and ends with a capstone built on Switchyard, like the tracks you can take today. They aren't written yet, so their parts and weeks may change.

- **Security engineering:** infrastructure and AI security. Threat modelling, fuzzing and crash triage, identity and access, detection with eBPF, and the software and model supply chain. Capstone: a runtime security agent, with a Rust eBPF sensor and a Go control plane that pushes detection and enforcement policy.
- **ML systems and GPU performance:** what runs under the models. GPU kernels in CUDA and Triton, compilers and graph capture, distributed training, and the internals of an inference engine. Capstone: a minimal LLM inference engine with a paged KV cache and continuous batching, served behind the AI track's gateway.
- **Kernel, OS and eBPF:** building, booting and debugging the Linux kernel, modules and drivers, scheduling and memory, eBPF in depth, and the storage and network stacks. Capstone: a custom CPU scheduler, written with sched_ext and tuned for Switchyard's data plane.
- **Embedded, IoT and edge:** systems on small hardware, without an operating system or with a real-time one. Bare-metal Rust, interrupts and DMA, a PID control loop and sensor fusion, sensors and protocols, low power, and safe firmware updates. It also prepares you for robotics software roles. Capstone: a device fleet with signed updates that survive power cuts, managed by a Go control plane.
