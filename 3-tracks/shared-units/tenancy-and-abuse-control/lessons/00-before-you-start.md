# 00 Before you start

> Shared unit: Tenancy and abuse control · Time: ~1 h · Builds on: [Core 03](../../../../2-core/03-docker-and-postgres/README.md) and [Core 08](../../../../2-core/08-shipping-safely/README.md)

## What this unit is about

Switchyard's jobs API used to have one customer. Now it has two, Acme and Blue, sharing the same servers, the same PostgreSQL table and the same Redis. Each customer is a **tenant**: an organisation whose data and usage are kept apart from every other organisation's, even though they all run on one system.

Sharing is cheap, and it's how most software-as-a-service works. It also adds three questions that a single-customer service never had to answer on every request:

1. **Who is calling?** Not "who says they are": who has *proved* it. A request that says `tenant=blue` in its URL proves nothing; anyone can type that.
2. **What may they do and see?** A Blue reader may read Blue's jobs. It may not create jobs, and it may never see one of Acme's, even when both tenants use the same job ID.
3. **How much may they use?** One tenant running a script in a tight loop must not slow the service down for the other.

This unit answers each one with a standard building block, and then tries to break it. **Who** is a signed access token (a JWT) that only the service's issuer can mint. **What** is a route policy in the API plus row-level security inside PostgreSQL, so even a forgotten `WHERE` can't leak another tenant's row. **How much** is a token bucket per tenant, first in memory and then in Redis, so several copies of the API share one budget.

## The words, once

You'll meet these in every lesson. Each lesson explains them properly when they first matter.

| Word | Meaning here |
|---|---|
| Tenant | A customer organisation: `acme` or `blue` |
| Client | A program a tenant runs, provisioned with an ID and a secret |
| Principal | Who a request acts as: subject (client ID), tenant and role |
| Role | `reader` (may read jobs) or `writer` (may read and create) |
| Access token | A short-lived, signed statement of the principal, sent with each request |
| JWT | JSON Web Token: the token format used here, three base64url parts joined by dots |
| JWKS | JSON Web Key Set: the issuer's *public* keys, published so others can check signatures |
| RLS | Row-level security: a PostgreSQL rule that filters rows for a role |
| Token bucket | A rate limit that allows a short burst, then a steady rate |

## What you need

- **Go 1.26.6 or later**, from the core.
- **Docker**, from Core 03. Lesson 04 starts a PostgreSQL container and lesson 06 a Redis one, both published only on loopback (127.0.0.1). The gate starts and removes its own.
- **Bash, Python 3 and curl**, for the lab and the gate.
- **For lessons 09 and 10 only:** the finished lab from the [Kubernetes and delivery](../../kubernetes-and-delivery/README.md) unit (its kind cluster, `kubectl` and `helm`), plus OpenSSL. Those two lessons work in that unit's directory.

Check them:

~~~bash
go version && docker version --format '{{.Server.Version}}' && python3 --version && curl --version | head -1 | cut -d' ' -f1-2
~~~

~~~text
go version go1.26.6 linux/amd64
29.7.1
Python 3.14.7
curl 8.5.0
~~~

Your versions may be newer. Fetch the two images now, so the lessons don't stop to download them:

~~~bash
docker pull postgres:17 && docker pull redis:8
~~~

## Set up a working directory

From your Blueprint checkout, save the repository path (the gate lives there) and make a fresh directory for this unit's code:

~~~bash
export blueprint="$PWD"
mkdir -p ~/blueprint/tenancy && cd ~/blueprint/tenancy
~~~

Everything you write goes in that directory, as one Go module, `switchyard/tenantlab`. Lesson 01 creates it. If you open a new terminal later, `cd` back there and set `blueprint` again.

## The map

| Lesson | You build | You run |
|---|---|---|
| 01 | The issuer: signing keys, tokens, and the `/token` and `/jwks.json` routes | A probe that decodes a real token, part by part |
| 02 | The verifier | Nine forged or wrong tokens, each refused with its own reason |
| 03 | Tests for the token boundary and for key rotation | A rotation that forgets one step, and the error it causes |
| 04 | The jobs table, its row policy, and a tenant-scoped store | psql sessions as the runtime role: hidden rows, refused writes, a leaked tenant |
| 05 | The route policy and a per-tenant token bucket | The whole HTTP policy against an in-memory store |
| 06 | The token bucket in Redis | Two "API instances" sharing one budget, and Redis paused |
| 07 | The command that wires it all together | A full curl session: tokens, jobs, 429s, two instances, a Redis outage |
| 08 | The live test | The gate, and a one-word bug that only one check catches |
| 09 | SPIRE on the Kubernetes lab; SPIFFE TLS for the gateway, the voters and a client | Voters that couldn't elect a leader, electing again on SVIDs; the agent's attestation of a process; rotation with no restarts; an entry that makes a stranger the writer |
| 10 | An access review script, and a least-privilege database login | The review before and after; a job run end to end on the new login; a grant cut too far |

Lessons 01–03 need only Go. From lesson 04 on, the lab containers stay running between lessons; lesson 08 removes them. Lessons 09 and 10 use the Kubernetes lab instead.

Read more: [OWASP Multi-Tenant Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html), a short checklist of the ways shared systems leak between tenants.
