# Container runtime gate

Run from the learner workspace, the directory that holds `lab/` and `runbox/`:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/05-containers-from-the-kernel-up/gate/run.sh" "$PWD"
~~~

It needs Rust 1.89+, Python 3.11+, `slirp4netns` and a systemd user session. It doesn't need root, Docker or a registry, and it downloads nothing but the pinned crates, on the first run. It starts itself again in a cgroup scope of its own, and takes about a minute.

| Check | Required result |
|---|---|
| Rust | `cargo fmt --check`, Clippy with `-D warnings`, and all 81 tests pass |
| Pull | Three layers arrive with the digests that Python computed, the token goes to nobody else, and a broken download goes on where it stopped |
| Hostile images | Six are refused, nothing of them is kept, and a directory outside stays the same to the last byte |
| Layers | Replaced, removed and restarted contents add up, and eight containers at once see only their own changes |
| Isolation | One process tree, one network card, no old root, 8 of 41 capabilities, a filter, and no use of an open file or a read-only volume |
| Limits | Too much memory ends the whole container with 137 and a reason, and one process too many is refused |
| Network | A published port answers on 127.0.0.1 only, and a container can't reach what listens on 127.0.0.1 here |
| The end | `SIGTERM` gets a goodbye. Even after `kill -9`, the next start leaves no files, cgroups or helpers behind |
| Negative controls | Each of ten single-bug copies fails its named test with its named message |

[`registry.py`](registry.py) makes the images and serves them, and [`battery.py`](battery.py) uses the runtime from outside. Neither shares code with it. Times are printed for your notes and aren't part of the verdict. Compare the outcome with the [reference evidence](../evidence/README.md).
