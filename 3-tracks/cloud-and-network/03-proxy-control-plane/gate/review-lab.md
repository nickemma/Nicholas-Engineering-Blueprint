# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the tenant routes pull request, reviewed and fixed in your own workspace for this module. Run it from that workspace:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/03-proxy-control-plane/gate/review-lab.sh" "$PWD"
~~~

It needs Go, Rust and Bash. Its origins and proxy listen on ports the kernel picks, so nothing else you run gets in the way. It builds your proxy with `--target-dir target`, as the module's gate does, and runs it from a temporary directory, so it leaves your files alone. When its own checks are done, it runs the [module's gate](README.md) on the same code. The whole run took about two minutes on the machine the [evidence](../evidence/README.md#review-lab) comes from.

## What it checks

1. `REVIEW.md` at the top of your workspace has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line` whose file exists in your workspace, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right; the lab's worked review is for that.
2. `cargo fmt`, `cargo clippy` and `cargo test` are clean, and the proxy builds.
3. It starts two origins, each answering with its own number, and your proxy in managed mode between them, with its sockets in a private directory. It connects to `tenants.sock` and sends a table of 50,000 tenants. The proxy must log `tenants: generation 1 applied`, and route each of 1,000 sampled tenants as the table says. It asks the proxy itself, through `/t/<tenant>/`, and reads which origin answered.
4. **A table with one bad route is rejected, and the last good table keeps serving.** The next table moves every tenant to the other origin and gives tenant `t-25000` origin 7. The proxy must log a rejection that names the generation, and every sampled tenant must still go where the previous table said.
5. **A table older than the one serving is refused.** With generation 3 serving, it sends generation 2 with every tenant moved. The proxy must log a line about generation 2, and every sampled tenant must stay where generation 3 put it.
6. **Requests don't wait while a table is applied.** It sends 200 requests a second for three seconds with no updates, then for three seconds while a 50,000-tenant table arrives every 100 ms. The 99th percentile with updates must be within 25 ms of the one without.
7. **Memory stays bounded while the control plane flaps.** Eight connections open at once, and each sends 12 tables as fast as the socket takes them. The proxy's resident memory, read from `/proc/PID/status` every 10 ms, must not grow by more than 64 MiB. A send that waits is fine: that's the proxy slowing the control plane down.
8. **After the control plane settles, its last table is the one serving.** When the eight connections are done, it sends one more table with the highest generation. The proxy must apply it within 60 seconds, and route every sampled tenant as it says.
9. The [module's gate](README.md) passes on the same code.

## A fail looks like

The pull request as written, before any fix, with no `REVIEW.md` yet (only the lines that fail are shown; the module's gate passes):

~~~text
FAIL  REVIEW.md: write your review in REVIEW.md at the top of your module, before you fix anything
FAIL  a table with one bad route is rejected, and the last good table keeps serving
      the proxy logged "tenants: rejected: generation 2: invalid route for tenant \"t-25000\""
      then: 0 of 1000 sampled tenants routed as expected, 500 to the other origin, 500 with no route
      tenants t-00000 to t-49950 aren't routed as the last good table says
FAIL  a table older than the one serving is refused
      generation 3 serving, then generation 2 arrived; the proxy logged "tenants: generation 2 applied, 50000 routes"
      then: 0 of 1000 sampled tenants routed as expected, 1000 to the other origin, 0 with no route
FAIL  requests don't wait while a table is applied
      p99 1.4 ms with no reloads; 78.9 ms while a 50000-tenant table arrived every 100 ms (600 requests each, at 200 a second)
FAIL  memory stays bounded while the control plane flaps
      8 connections sent 12 tables of about 1.5 MiB each in 0.4 s: resident memory went from 22 MiB to 174 MiB
~~~

Fixing one thing at a time shows that each check stands on its own. Each partial fix below has every other fix in place, and only the check named fails:

| Fixed all but | Still fails |
|---|---|
| A bad route: it's skipped, and the rest of the table applied | The bad route: no rejection is logged, because the table is applied without tenant `t-25000` |
| The generation check | The older table, applied over the newer one |
| The lock: the table is parsed while the write lock is held | Requests wait: p99 105.2 ms with updates, 1.8 ms without |
| The runtime: the parse is outside the lock, but in a Tokio task | Requests wait: p99 108.0 ms with updates, 1.8 ms without. Moving the parse out of the lock isn't enough on its own |
| The queue: it has no bound | Bounded memory: resident memory went from 21 MiB to 178 MiB |

A pass is shown in the [review lab](../review-lab.md#step-4-fix-it).
