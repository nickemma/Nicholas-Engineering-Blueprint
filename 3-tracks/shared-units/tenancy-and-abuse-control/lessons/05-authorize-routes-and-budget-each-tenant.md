# 05 Authorize routes and budget each tenant

> Shared unit: Tenancy and abuse control · Time: ~5 h · Builds on: 04

## The problem

You now have the pieces: a verifier that turns a token into a principal, and a store that confines PostgreSQL to one tenant. Two gaps remain before they make an API.

**What may this principal do?** A valid token proves who's calling. It doesn't say they may create jobs. Acme gave its dashboard a `reader` client precisely so that a bug or a leaked token there can't create anything. The API has to look at the role and decide, for each route.

**How much may this tenant use?** Blue's developer writes a loop to poll a job and forgets the `sleep`. Their script sends 5,000 requests a second, all perfectly authorized. The servers and the database are shared, so Acme's dashboard slows to a crawl. Nothing about Blue's requests is *wrong*, there are just too many of them. The API needs a budget per tenant, and a polite way to say "slow down, try again in a second".

## The mental model

Every protected request passes four gates, in this order, and the first one that says no decides the answer:

~~~text
"Bearer …" ─▶ 1 authenticate ─▶ 2 authorize ─▶ 3 tenant budget ─▶ 4 handler
                │                 │                │                  │
               401               403          429 (+ Retry-After)   400, 404, 409
           who are you?    you may not do     slow down            or the job
                            that                503 if the budget
                                                can't be checked
~~~

The budget is a **token bucket**, one per tenant. (These tokens are units of allowance, nothing to do with access tokens.)

~~~text
bucket holds at most 2 ("burst")      each request takes 1
it refills at 1 per second            empty → 429, "Retry-After: 1"

t=0.0  ●●  take → ●   take → (empty)   take → 429
t=0.4  ◐   (0.4 refilled)                take → 429, retry in 0.6 s
t=1.0  ●   (a full one)                  take → 200
~~~

A burst lets a client do a few things at once, like a page loading three jobs. The refill rate caps the long-run average. And each tenant has its own bucket, so Blue's empty bucket doesn't touch Acme's.

## The pattern

**Authenticate, then authorize, then spend the tenant's budget, then touch the database: in that order, and with identity only ever taken from the verified token.** Map each route to an explicit operation, and list what each role may do, so anything not listed is refused. Answer "not yours" and "doesn't exist" identically. When a tenant is over budget, return `429 Too Many Requests` with `Retry-After`, the number of seconds to wait.

## Build it

### Step 1: A bucket per tenant

Create `internal/quota/local.go`:

<!-- file: internal/quota/local.go -->
~~~go
package quota

import (
	"context"
	"errors"
	"time"

	"golang.org/x/time/rate"
)

type Decision struct {
	Allowed bool
	Retry   time.Duration
}

type Limiter interface {
	Take(context.Context, string) (Decision, error)
}

type Local struct {
	buckets  map[string]*rate.Limiter
	interval time.Duration
	now      func() time.Time
}

func NewLocal(tenants []string, burst int, interval time.Duration, now func() time.Time) *Local {
	buckets := make(map[string]*rate.Limiter, len(tenants))
	for _, tenant := range tenants {
		buckets[tenant] = rate.NewLimiter(rate.Every(interval), burst)
	}
	return &Local{buckets: buckets, interval: interval, now: now}
}

func (l *Local) Take(_ context.Context, tenant string) (Decision, error) {
	bucket, known := l.buckets[tenant]
	if !known {
		return Decision{}, errors.New("tenant quota missing")
	}
	now := l.now()
	if bucket.AllowN(now, 1) {
		return Decision{Allowed: true}, nil
	}
	delay := time.Duration((1 - bucket.TokensAt(now)) * float64(l.interval))
	return Decision{Retry: delay}, nil
}
~~~

- `Decision` is what any limiter returns: allowed or not, and if not, how long until it would be.
- `Limiter` is an **interface** with one method. The API depends on this, not on a particular limiter, so lesson 06 can swap in a Redis-backed one without changing the API.
- `Local` keeps one `rate.Limiter` per tenant, from Go's `golang.org/x/time/rate` package, which implements the token bucket. `rate.Every(interval)` means "one token per `interval`", and `burst` is the bucket's size.
- The tenants are fixed when it's built, from provisioning. A tenant not in the map gets an **error**, not a fresh bucket: if anyone could create a bucket by naming a tenant, the map could grow without limit.
- `Take` asks the bucket for one token at `l.now()`, a clock passed in so tests can control time. If it's refused, `TokensAt(now)` says how full the bucket is (say 0.4), and `(1 − 0.4) × interval` is how long until there's a whole token: 600 ms.

### Step 2: Test refill and separation

Create `internal/quota/local_test.go`:

<!-- file: internal/quota/local_test.go -->
~~~go
package quota

import (
	"testing"
	"time"
)

func TestLocalBucketRefills(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	local := NewLocal([]string{"acme", "blue"}, 2, time.Second, func() time.Time { return now })
	want := func(tenant string, allowed bool) {
		t.Helper()
		got, err := local.Take(t.Context(), tenant)
		if err != nil || got.Allowed != allowed || (!allowed && got.Retry <= 0) {
			t.Fatalf("quota = %+v, %v", got, err)
		}
	}
	want("acme", true)
	want("acme", true)
	want("acme", false)
	want("blue", true)
	now = now.Add(time.Second)
	want("acme", true)
	want("acme", false)
	t.Log("the noisy tenant exhausted its bucket; a different tenant kept its budget")
}
~~~

Two tenants, a burst of 2, one token a second, and a clock the test moves by hand. Acme takes two, is refused the third (with a positive retry), Blue still gets one, and a second later Acme gets exactly one more.

~~~bash
go test -race -count=1 -v ./internal/quota
~~~

<!-- run: go test -race -count=1 -v ./internal/quota -->

~~~text
=== RUN   TestLocalBucketRefills
    local_test.go:25: the noisy tenant exhausted its bucket; a different tenant kept its budget
--- PASS: TestLocalBucketRefills (0.00s)
PASS
ok  	switchyard/tenantlab/internal/quota	1.034s
~~~

### Step 3: Routes, roles and operations

The API is one file, `internal/api/api.go`, in three parts. Create it with the types and the policy:

<!-- file: internal/api/api.go -->
~~~go
package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"switchyard/tenantlab/internal/identity"
	"switchyard/tenantlab/internal/jobs"
	"switchyard/tenantlab/internal/quota"
)

type JobStore interface {
	Get(context.Context, string, string) (jobs.Job, error)
	Create(context.Context, string, jobs.Job) error
}

type Server struct {
	Verify *identity.Verifier
	Store  JobStore
	Quota  quota.Limiter
	Now    func() time.Time
}

type action string

const (
	readJob   action = "read"
	createJob action = "create"
)

func allowed(role string, operation action) bool {
	switch role {
	case "reader":
		return operation == readJob
	case "writer":
		return operation == readJob || operation == createJob
	default:
		return false
	}
}

func (s Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /jobs/{id}", s.protect(readJob, s.get))
	mux.Handle("POST /jobs", s.protect(createJob, s.create))
	return mux
}
~~~

- `JobStore` is the two store methods the API needs, as an interface. The real `jobs.Store` from lesson 04 satisfies it; the probe in step 6 uses an in-memory one.
- `Server` holds the four things every request needs: the verifier, the store, the limiter and a clock.
- `action` names the two operations, `read` and `create`. Routes are mapped to operations, and roles are granted operations, so adding a third route means choosing its operation, and it's covered by the policy automatically.
- `allowed` is the whole permission table. A reader may read; a writer may read and create; any other role may do nothing. The `default` case is the important one: a role nobody planned for gets nothing.
- `Routes` uses Go's method-and-path patterns: `GET /jobs/{id}` captures the ID, and a `POST` to a `GET` route gets `405` from the router before any of your code runs. Each route is wrapped in `protect` with its operation.

### Step 4: The four gates

Append `protect`:

<!-- append: internal/api/api.go -->
~~~go
func (s Server) protect(operation action, next func(http.ResponseWriter, *http.Request, identity.Principal)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		scheme, token, hasToken := strings.Cut(r.Header.Get("Authorization"), " ")
		if !hasToken || !strings.EqualFold(scheme, "Bearer") {
			token = ""
		}
		principal, err := s.Verify.Verify(token, s.Now())
		if err != nil {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "authentication required", http.StatusUnauthorized)
			return
		}
		if !allowed(principal.Role, operation) {
			http.Error(w, "permission denied", http.StatusForbidden)
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		decision, err := s.Quota.Take(ctx, principal.Tenant)
		if err != nil {
			slog.Warn("quota unavailable", "error", err)
			http.Error(w, "capacity check unavailable", http.StatusServiceUnavailable)
			return
		}
		if !decision.Allowed {
			seconds := max(1, int(math.Ceil(decision.Retry.Seconds())))
			w.Header().Set("Retry-After", strconv.Itoa(seconds))
			http.Error(w, "tenant quota exhausted", http.StatusTooManyRequests)
			return
		}
		next(w, r.WithContext(ctx), principal)
	})
}
~~~

1. **Authenticate.** Split the `Authorization` header at the first space. If the scheme isn't `Bearer` (in any capitalisation), use an empty token, which `Verify` refuses. Any verification failure gets the same `401` and a `WWW-Authenticate: Bearer` header, which tells a client what kind of credential to send. The reason is not sent back: an attacker probing for weaknesses learns nothing from it.
2. **Authorize.** The verified role against the route's operation. Refused: `403 Forbidden`. The caller is known; they just may not do this.
3. **Budget.** A 2-second deadline for everything that follows, then `Take` for the **verified** tenant. A limiter error (lesson 06's Redis being unreachable, say) gets `503`: the API can't tell whether this tenant is over budget, so it refuses rather than guessing. An empty bucket gets `429` with `Retry-After` in whole seconds, rounded **up** and at least 1: a client told "0" would retry at once.
4. **Handler,** with the principal, and the request carrying the deadline.

The order matters. A request with no valid token never reaches the budget, so a flood of garbage can't spend Acme's allowance; you couldn't even say whose allowance it would be. (Limiting unauthenticated traffic is a different job, usually done per IP address at the network edge.) And identity comes only from `principal`: there's no other place in this code a tenant could come from.

### Step 5: The handlers

Append them:

<!-- append: internal/api/api.go -->
~~~go
func (s Server) get(w http.ResponseWriter, r *http.Request, p identity.Principal) {
	id := r.PathValue("id")
	if !identity.ValidID(id) {
		http.Error(w, "invalid job ID", http.StatusBadRequest)
		return
	}
	job, err := s.Store.Get(r.Context(), p.Tenant, id)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		http.Error(w, "job not found", http.StatusNotFound)
	case err != nil:
		storeFailure(w, err)
	default:
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(job)
	}
}

func (s Server) create(w http.ResponseWriter, r *http.Request, p identity.Principal) {
	var job jobs.Job
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	decoder.DisallowUnknownFields()
	err := decoder.Decode(&job)
	if err != nil || decoder.Decode(new(any)) != io.EOF || !identity.ValidID(job.ID) ||
		strings.TrimSpace(job.Name) == "" || strings.ContainsRune(job.Name, 0) || utf8.RuneCountInString(job.Name) > 100 {
		http.Error(w, "invalid job", http.StatusBadRequest)
		return
	}
	err = s.Store.Create(r.Context(), p.Tenant, job)
	var pgErr *pgconn.PgError
	switch {
	case errors.As(err, &pgErr) && pgErr.Code == "23505":
		http.Error(w, "job already exists", http.StatusConflict)
	case err != nil:
		storeFailure(w, err)
	default:
		w.WriteHeader(http.StatusCreated)
	}
}

func storeFailure(w http.ResponseWriter, err error) {
	slog.Error("job store unavailable", "error", err)
	http.Error(w, "job store unavailable", http.StatusServiceUnavailable)
}
~~~

`get`:

- The path ID goes through `ValidID` before it reaches the database: `400` otherwise.
- It asks the store for `p.Tenant`'s job. `pgx.ErrNoRows` means "no such job **for this tenant**", and becomes `404 job not found`, the same response whether the job doesn't exist or belongs to someone else. A different answer for "exists, but not yours" would let Acme discover which IDs Blue uses.
- Any other store error is logged in full and answered with a bare `503`: the client gets no database details.

`create` checks the body strictly before going near the store:

- `http.MaxBytesReader` stops reading after 1 KB.
- `DisallowUnknownFields` refuses a body with a field `Job` doesn't have. So `{"id":"x","name":"y","tenant":"blue"}` is a `400`, not silently accepted: a client that thinks it can choose a tenant finds out at once that it can't.
- `decoder.Decode(new(any)) != io.EOF` refuses a second JSON value after the first.
- The ID must pass `ValidID`; the name must not be blank, must not contain a NUL byte (PostgreSQL text can't store one, so it would fail later as a confusing `503`), and must be at most 100 characters, matching the table's `CHECK`.
- PostgreSQL error code `23505` is a unique-key violation: the tenant already has a job with that ID, so `409 Conflict`.

Check it compiles:

~~~bash
go vet ./... && go build ./...
~~~

<!-- run: go vet ./... && go build ./... -->

### Step 6: Watch the whole policy

As in lessons 01 and 02, a probe makes the behaviour visible before the real test arrives in lesson 08. This one needs no database: it gives the API an in-memory store that behaves like lesson 04's, with rows keyed by tenant and ID.

Create `internal/api/peek_test.go`:

<!-- file: internal/api/peek_test.go -->
~~~go
package api

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"switchyard/tenantlab/internal/identity"
	"switchyard/tenantlab/internal/jobs"
	"switchyard/tenantlab/internal/quota"
)

// memoryStore stands in for PostgreSQL: rows are keyed by tenant and ID.
type memoryStore map[string]jobs.Job

func (m memoryStore) Get(_ context.Context, tenant, id string) (jobs.Job, error) {
	job, ok := m[tenant+"/"+id]
	if !ok {
		return jobs.Job{}, pgx.ErrNoRows
	}
	return job, nil
}

func (m memoryStore) Create(_ context.Context, tenant string, job jobs.Job) error {
	if _, exists := m[tenant+"/"+job.ID]; exists {
		return &pgconn.PgError{Code: "23505"}
	}
	m[tenant+"/"+job.ID] = job
	return nil
}

// TestPeekPolicy is a lesson probe: the whole HTTP policy, no database.
// Lesson 08 replaces it with a live test.
func TestPeekPolicy(t *testing.T) {
	issuer := identity.NewIssuer("switchyard-lab", "tenant-jobs")
	if err := issuer.Stage("k1"); err != nil {
		t.Fatal(err)
	}
	if err := issuer.Activate("k1"); err != nil {
		t.Fatal(err)
	}
	keys, err := issuer.JWKS()
	if err != nil {
		t.Fatal(err)
	}
	verifier := identity.NewVerifier("switchyard-lab", "tenant-jobs")
	if err := verifier.ReplaceJWKS(keys); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_767_225_600, 0)
	clock := func() time.Time { return now }
	token := func(subject, tenant, role string) string {
		signed, err := issuer.Issue(identity.Principal{Subject: subject, Tenant: tenant, Role: role}, now)
		if err != nil {
			t.Fatal(err)
		}
		return signed
	}
	acmeView, acmeWrite := token("acme-view", "acme", "reader"), token("acme-write", "acme", "writer")
	blueView := token("blue-view", "blue", "reader")
	store := memoryStore{
		"acme/shared":    {ID: "shared", Name: "Acme fixture"},
		"blue/shared":    {ID: "shared", Name: "Blue fixture"},
		"blue/blue-only": {ID: "blue-only", Name: "Blue private fixture"},
	}

	send := func(routes *Server, name, method, path, bearer, body string) {
		request := httptest.NewRequest(method, path, strings.NewReader(body))
		if bearer != "" {
			request.Header.Set("Authorization", "Bearer "+bearer)
		}
		recorder := httptest.NewRecorder()
		routes.Routes().ServeHTTP(recorder, request)
		line := fmt.Sprintf("%-34s → %d %s", name, recorder.Code, strings.TrimSpace(recorder.Body.String()))
		if retry := recorder.Header().Get("Retry-After"); retry != "" {
			line += "  (Retry-After: " + retry + ")"
		}
		fmt.Println(strings.TrimSpace(line))
	}

	roomy := &Server{Verify: verifier, Store: store, Now: clock,
		Quota: quota.NewLocal([]string{"acme", "blue"}, 20, time.Second, clock)}
	fmt.Println("-- who may do what (burst 20)")
	send(roomy, "no token", "GET", "/jobs/shared", "", "")
	send(roomy, "a made-up token", "GET", "/jobs/shared", "not-a-jwt", "")
	send(roomy, "acme reader reads shared", "GET", "/jobs/shared", acmeView, "")
	send(roomy, "blue reader reads shared", "GET", "/jobs/shared", blueView, "")
	send(roomy, "acme reader reads blue-only", "GET", "/jobs/blue-only", acmeView, "")
	send(roomy, "acme reader reads absent", "GET", "/jobs/absent", acmeView, "")
	send(roomy, "acme reader creates", "POST", "/jobs", acmeView, `{"id":"new","name":"Acme new"}`)
	send(roomy, "acme writer sends a tenant field", "POST", "/jobs", acmeWrite, `{"id":"new","name":"Acme new","tenant":"blue"}`)
	send(roomy, "acme writer creates new", "POST", "/jobs", acmeWrite, `{"id":"new","name":"Acme new"}`)
	send(roomy, "acme writer creates new again", "POST", "/jobs", acmeWrite, `{"id":"new","name":"Acme new"}`)
	send(roomy, "blue reader reads new", "GET", "/jobs/new", blueView, "")

	tight := &Server{Verify: verifier, Store: store, Now: clock,
		Quota: quota.NewLocal([]string{"acme", "blue"}, 2, time.Second, clock)}
	fmt.Println("-- how much (burst 2, one token a second)")
	for n := 1; n <= 3; n++ {
		send(tight, fmt.Sprintf("acme read %d", n), "GET", "/jobs/shared", acmeView, "")
	}
	send(tight, "no token, acme bucket empty", "GET", "/jobs/shared", "", "")
	send(tight, "blue read 1", "GET", "/jobs/shared", blueView, "")
	now = now.Add(400 * time.Millisecond)
	send(tight, "acme read 4, 0.4 s later", "GET", "/jobs/shared", acmeView, "")
	now = now.Add(600 * time.Millisecond)
	send(tight, "acme read 5, 1 s later", "GET", "/jobs/shared", acmeView, "")
}
~~~

- `memoryStore` returns `pgx.ErrNoRows` for a missing tenant/ID pair and a `23505` error for a duplicate, the same errors the real store produces, so the API can't tell the difference.
- It issues three tokens: an Acme reader, an Acme writer and a Blue reader.
- The first server has a roomy budget (20), to show **who may do what** without the limiter getting in the way.
- The second has a burst of 2 and one token a second, to show **how much**. The probe moves its clock by hand.

~~~bash
go test -count=1 -v -run TestPeekPolicy ./internal/api
~~~

<!-- run: go test -count=1 -v -run TestPeekPolicy ./internal/api -->

~~~text
=== RUN   TestPeekPolicy
-- who may do what (burst 20)
no token                           → 401 authentication required
a made-up token                    → 401 authentication required
acme reader reads shared           → 200 {"id":"shared","name":"Acme fixture"}
blue reader reads shared           → 200 {"id":"shared","name":"Blue fixture"}
acme reader reads blue-only        → 404 job not found
acme reader reads absent           → 404 job not found
acme reader creates                → 403 permission denied
acme writer sends a tenant field   → 400 invalid job
acme writer creates new            → 201
acme writer creates new again      → 409 job already exists
blue reader reads new              → 404 job not found
-- how much (burst 2, one token a second)
acme read 1                        → 200 {"id":"shared","name":"Acme fixture"}
acme read 2                        → 200 {"id":"shared","name":"Acme fixture"}
acme read 3                        → 429 tenant quota exhausted  (Retry-After: 1)
no token, acme bucket empty        → 401 authentication required
blue read 1                        → 200 {"id":"shared","name":"Blue fixture"}
acme read 4, 0.4 s later           → 429 tenant quota exhausted  (Retry-After: 1)
acme read 5, 1 s later             → 200 {"id":"shared","name":"Acme fixture"}
--- PASS: TestPeekPolicy (0.01s)
PASS
ok  	switchyard/tenantlab/internal/api	0.014s
~~~

Each line is one decision. In the first block:

- No token and a made-up one: `401`, without a hint of why.
- Both readers read `shared` and get **their own** tenant's job: one ID, two rows.
- Acme asking for `blue-only` gets exactly the same `404` as asking for a job that doesn't exist.
- An Acme reader creating: `403`. The token is fine; the role isn't.
- A writer sending a `tenant` field: `400`. A writer creating `new`: `201`, then `409` the second time.
- Blue asking for Acme's brand-new job: `404`.

In the second block, the bucket at work:

- Two reads pass, the third gets `429` and `Retry-After: 1`.
- A request with **no token** while Acme's bucket is empty gets `401`, not `429`: authentication comes first, and spends nothing.
- Blue isn't affected by Acme's empty bucket.
- 0.4 s later Acme is still refused: 0.4 of a token isn't a token. The limiter said "600 ms", and `Retry-After` rounds that up to 1.
- After a full second, one more read passes.

## Break it

Loosen the policy by one operation. In `allowed`, change the reader case to:

~~~go
	case "reader":
		return operation == readJob || operation == createJob
~~~

and run the probe again:

~~~text
acme reader creates                → 201
acme writer creates new            → 409 job already exists
acme writer creates new again      → 409 job already exists
--- PASS: TestPeekPolicy (0.01s)
PASS
~~~

The reader created the job, so the writer's create, which was meant to succeed, now gets `409`. And the probe still says `PASS`. It prints; it doesn't check. A policy table is exactly the kind of code where a one-word mistake goes unnoticed, which is why lesson 08's live test asserts `403` for a reader's create, and fails the gate if it isn't. Put the line back.

## Check it

1. Why does authentication come before the budget? What would go wrong the other way round?
2. A Blue reader asks for `GET /jobs/blue-only` and gets the job. An Acme reader asks for the same path. What do they get, and why that status rather than `403`?
3. Why is a request body with a `tenant` field refused rather than ignored?
4. The limiter says the next token arrives in 150 ms. What does `Retry-After` say, and why not `0`?
5. Lesson 06's Redis limiter fails to answer. Why `503`, rather than letting the request through?
6. Blue sends 5,000 requests a second. What happens to Acme's requests?

<details>
<summary>Answers</summary>

1. Without a verified token there's no trustworthy tenant, so there's no bucket to charge. Charging the bucket named in an unverified token would let anyone empty any tenant's budget with garbage requests.
2. `404 job not found`. To Acme, Blue's job must be indistinguishable from no job at all; a `403` would confirm that the ID exists.
3. Refusing tells a client with the wrong idea that it's wrong, immediately. Ignoring it would make the request appear to work, for the wrong tenant from the client's point of view.
4. `1`. It's whole seconds, rounded up, and at least one. A client told `0` would retry at once and be refused again.
5. The API can't know whether this tenant is over budget. Letting requests through would remove the limit exactly when part of the system is failing. Lesson 06 looks at this trade-off.
6. Nothing: Blue's requests are refused by Blue's bucket. Acme's bucket is separate. (Blue's refused requests still cost the servers a little work each, which is why real systems also limit at the edge.)

</details>

This proves the API turns a token into a principal, enforces a closed list of role permissions, answers a cross-tenant read exactly like a missing row, and gives each tenant its own budget. It doesn't prove the budget holds when there's **more than one copy** of the API: each copy here would have its own buckets. That's lesson 06.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Every request `401`, including good tokens | Verifier built with a different issuer/audience, or its keys loaded before `Stage` | Build the verifier from the same names, after the key exists |
| A good request gets `503 capacity check unavailable` | The tenant isn't in `NewLocal`'s list | Pass every provisioned tenant when building the limiter |
| `Retry-After: 0` | Rounding down, or no minimum | `max(1, ceil(seconds))` |
| A writer's create gets `400` | An extra field, a second JSON value, a name over 100 characters, or an ID with a `.` or space | Send exactly `{"id":…,"name":…}` |
| `405 Method Not Allowed` | Wrong method for the path, such as `POST /jobs/x` | `GET /jobs/{id}` and `POST /jobs` only |

Read more: Go documentation, [`golang.org/x/time/rate`](https://pkg.go.dev/golang.org/x/time/rate), for `Limiter`, `AllowN` and `TokensAt`, and [RFC 6585](https://www.rfc-editor.org/rfc/rfc6585.html), section 4, which defines `429 Too Many Requests`.
