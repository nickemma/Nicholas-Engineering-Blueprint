# Reservations and inventory gate

Run from the learner workspace, the directory that holds `inventory/` and `trips/`:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/06-reservations-and-inventory/gate/run.sh" "$PWD"
~~~

It needs Rust 1.89+, Go 1.26.6+ and Python 3.11+. It runs locally with no services, and takes about a minute. The first run needs network access to fetch the two pinned crates.

| Check | Required result |
|---|---|
| Rust | `cargo fmt --check`, Clippy with `-D warnings`, and the five inventory tests pass |
| Go | `gofmt`, `go vet`, and every test under `-race` pass, the order tests against the release `inv` |
| Search | On one generated day and 300 queries, per-leg and batched seat checks keep the same trips |
| Rebooking | Every LHR closure plan, greedy and both flow methods, passes the independent checker |
| Negative controls | Each of seven single-bug copies fails its named test with its named message: own-nest availability, wall clock in apply, no compensation, no MCT, wait only at the origin, no reverse room, no potentials |

Timings from `searchbench`, `rebookbench` and `applycost` are printed for your notes and aren't part of the verdict. Compare the outcome with the [reference evidence](../evidence/README.md).
