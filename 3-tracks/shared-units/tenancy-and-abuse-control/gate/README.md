# Tenancy and abuse control gate

From the Blueprint checkout, rebuild the lessons and run the live gate.

~~~bash
SWITCHYARD_TENANCY_LIVE=1 python3 scripts/replay_lessons.py 3-tracks/shared-units/tenancy-and-abuse-control
~~~

From the learner directory, run the same checks on the code you built.

~~~bash
SWITCHYARD_TENANCY_LIVE=1 bash "$blueprint/3-tracks/shared-units/tenancy-and-abuse-control/gate/run.sh" "$PWD"
~~~

Leaving out `SWITCHYARD_TENANCY_LIVE=1` runs formatting, vet, and the race-enabled token and local bucket checks. The live gate provisions `postgres:17` and `redis:8` on dynamically assigned loopback ports, with a distinct PostgreSQL runtime login. It removes the temporary services and their anonymous volumes after the run.

Check these outcomes in the [reference capture](../evidence/README.md).

1. The issuer refuses unknown credentials. The verifier checks issuer, audience, expiry, and signature. Both keys verify during rotation overlap.
2. The CLI issues a token, publishes its public keys, and uses the token to create and read a job.
3. The API enforces reader and writer permissions and finds jobs only within the authenticated tenant. The dedicated database runtime login also sees zero fixture rows and cannot insert without tenant context.
4. Two API instances sharing Redis admit 2 of 16 reads for the busy tenant and return 429 with Retry-After for the other 14. The quiet tenant still reads its own job.
5. Pausing Redis makes the quota step return 503 before the pause ends. The negative control swaps in one local bucket per API instance and the same quota assertion catches the four accepted reads.

## Try the API manually

[Lesson 07](../lessons/07-wire-and-run-the-lab.md) runs the server by hand against a lab PostgreSQL and Redis: provisioning clients, giving the runtime role a password, getting tokens with `curl`, two instances sharing a Redis bucket, and a Redis pause. The CLI makes a new signing key at every start, so a token from one instance is refused by another; the gate's two API instances start from the same trusted key snapshot so they accept the same token.
