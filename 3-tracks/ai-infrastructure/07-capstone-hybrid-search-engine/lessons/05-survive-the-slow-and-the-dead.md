# 05 Survive the slow and the dead

> Hybrid search engine capstone · Week 2 · Time: ~8 h · Builds on: 04, Core 02

## The problem

A search needs all four shards, so it's as slow as the slowest and as fragile as the weakest. Adding machines makes that worse.

Say that a shard is slow once in a hundred requests. How often is a search slow?

~~~text
 1 shard     1%
 4 shards    1 - 0.99⁴   =  4%
 100 shards  1 - 0.99¹⁰⁰ = 63%
~~~

You now have two replicas of each shard, and so far the second one only waits for its leader to die. It can do more than that.

## The mental model

~~~text
 one shard of one search

 0 ms    ask replica A ────────────────────── (frozen)          cancelled
 10 ms   no answer yet, and there's budget
         ask replica B ──────▶ answer at 12 ms ──▶ use it ──────────┘
                                                   A was beaten: count it as a failure
 500 ms  if nobody has answered: give up, and say "shard 1" is missing
~~~

| Term | Meaning here |
|---|---|
| **Tail** | The slowest few answers: p99 and beyond |
| **Hedged request** | A second request, sent only if the first is slow. The first answer wins |
| **Budget** | How many extra requests are allowed: here, one for every ten |
| **Partial result** | An answer without some of the shards, that says which |
| **Broken or busy** | A broken replica should be left alone. A busy one is doing its job |

## The pattern

**Ask twice, but rarely.** One request in a hundred is slow for reasons of its own, and asking somebody else fixes that. When *every* request is slow, the cause is load, and asking twice doubles it. The budget is what tells the two apart, without having to know which it is.

## Build it

### Step 1: Decide what counts as broken

The breaker from lesson 03 goes on every replica. It needs to know what a failure is. Which of these should count towards leaving a replica alone?

1. The connection was refused.
2. 503, "too busy".
3. 421, "still copying".
4. 400, "2 numbers of length 3".
5. It hadn't answered when a request sent 10 ms later had.
6. The client hung up, so we cancelled.

<details>
<summary>Answers</summary>

1, 3 and 5.

- **Not 2.** If busy counted, the breaker would open, and that replica's share would go to the other one. Which would then be busy.
- **Not 4.** The question is bad, not the replica. If it counted, one client sending the same bad question again and again could switch off every shard for everybody.
- **5 matters most.** A frozen replica never says anything. It's always beaten and cancelled, so nothing would ever be counted against it.
- **Not 6**, as in lesson 03.

</details>

### Step 2: Ask a shard, not a server

Create `coordinator/cluster/replica.go`:

<!-- file: coordinator/cluster/replica.go -->
~~~go
package cluster

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"switchyard/search/breaker"
)

const (
	// The longest a search waits for one shard. The rest of its second is for
	// everything else.
	limit = 500 * time.Millisecond
	// A copy that hasn't heard from its leader for this long may be missing changes.
	stale = 5 * time.Second

	most  = 10  // extra requests that may be saved up
	share = 0.1 // of all requests may be extra ones, in the long run
)

type replica struct {
	url     string
	breaker breaker.Breaker
}

// Stats counts requests to replicas since the start.
type Stats struct {
	Asked  atomic.Int64 // first requests: one for each shard of each search
	Extra  atomic.Int64 // second ones, because the first was slow or failed
	Denied atomic.Int64 // second ones that the budget didn't allow
}

// budget keeps second requests rare. If everything is slow, asking twice makes it
// slower still.
type budget struct {
	mu     sync.Mutex
	tokens float64
}

func (b *budget) earn() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.tokens = min(most, b.tokens+share)
}

func (b *budget) spend() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// ask gets a shard's answer from one replica. If that one fails, or takes too long,
// it asks another as well, and takes whichever answer comes first.
func (c *Cluster) ask(ctx context.Context, s int, q Question) (Found, error) {
	replicas := c.pick(s)
	if len(replicas) == 0 {
		return Found{}, fmt.Errorf("shard %d: every replica has been failing", s)
	}
	limited, cancel := context.WithTimeout(ctx, limit)
	defer cancel() // whoever is still working can stop

	type answer struct {
		from  int
		found Found
		err   error
	}
	answers := make(chan answer, len(replicas))
	sent, waiting := 0, 0
	send := func() {
		a := answer{from: sent}
		sent++
		waiting++
		go func() {
			a.err = c.call(limited, replicas[a.from].url+"/search", q, &a.found)
			answers <- a
		}()
	}
	c.budget.earn()
	c.Stats.Asked.Add(1)
	send()
	slow := time.NewTimer(c.HedgeAfter)
	defer slow.Stop()
	for {
		select {
		case <-slow.C:
		case a := <-answers:
			waiting--
			if ctx.Err() == nil { // if the caller left, it says nothing about the replica
				replicas[a.from].breaker.Report(!broken(a.err))
			}
			if a.err == nil {
				if a.from > 0 && waiting > 0 {
					// The first had a head start, and was beaten.
					replicas[0].breaker.Report(false)
				}
				return a.found, nil
			}
			if waiting == 0 && (sent == len(replicas) || ctx.Err() != nil) {
				return Found{}, fmt.Errorf("shard %d: %w", s, a.err)
			}
			if waiting > 0 {
				continue
			}
		}
		if sent == len(replicas) {
			continue
		}
		if c.budget.spend() {
			c.Stats.Extra.Add(1)
			send()
			continue
		}
		c.Stats.Denied.Add(1)
		if waiting == 0 {
			return Found{}, fmt.Errorf("shard %d: failed, and too much is failing to try again", s)
		}
	}
}

// pick lists the replicas worth asking, in a random order.
func (c *Cluster) pick(s int) []*replica {
	var worth []*replica
	for _, i := range rand.Perm(len(c.shards[s])) {
		if r := c.shards[s][i]; r.breaker.Allow() {
			worth = append(worth, r)
		}
	}
	return worth
}

// broken says whether an error is a reason to leave a replica alone. One that's busy
// isn't broken: sending its share to the others would make them busy too. And a bad
// question is the question's fault.
func broken(err error) bool {
	var refused *Refused
	if errors.As(err, &refused) {
		return refused.Status == http.StatusInternalServerError ||
			refused.Status == http.StatusMisdirectedRequest
	}
	return err != nil
}
~~~

Follow `ask` through the four cases: the first answers in time, the first is slow, the first fails at once, and both fail. A failure doesn't wait for the timer, because there's nothing left to wait for.

Update `coordinator/cluster/cluster.go`. A shard is now a list of replicas, and `Search` returns what's missing:

<!-- edit: coordinator/cluster/cluster.go -->
~~~go
	"encoding/json"
	"fmt"
~~~

Replace it with:

~~~go
	"encoding/json"
	"errors"
	"fmt"
~~~

<!-- edit: coordinator/cluster/cluster.go -->
~~~go
	"strings"
	"time"
~~~

Replace it with:

~~~go
	"strings"
	"sync"
	"time"
~~~

<!-- edit: coordinator/cluster/cluster.go -->
~~~go
	Words   []rank.Post `json:"words"`
}
~~~

Replace it with:

~~~go
	Words   []rank.Post `json:"words"`
	// How long ago the replica last knew that it had every change.
	BehindMs int64 `json:"behind_ms"`
}
~~~

<!-- edit: coordinator/cluster/cluster.go -->
~~~go
type Cluster struct {
	shards []string
	http   *http.Client
}

// Connect takes the shards' addresses in order: 127.0.0.1:7001,127.0.0.1:7002
func Connect(addresses string) *Cluster {
	var urls []string
	for address := range strings.SplitSeq(addresses, ",") {
		urls = append(urls, "http://"+address)
	}
	return New(urls)
}

func New(shards []string) *Cluster {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// The default keeps two idle connections to each host and closes the rest.
	transport.MaxIdleConnsPerHost = 64
	return &Cluster{shards: shards, http: &http.Client{Transport: transport}}
}
~~~

Replace it with:

~~~go
type Cluster struct {
	shards     [][]*replica // a shard's leader is its first
	http       *http.Client
	HedgeAfter time.Duration
	budget     budget
	Stats      Stats
}

// Connect takes the shards in order, each with its leader first and then its copies:
// 127.0.0.1:7001/127.0.0.1:7011,127.0.0.1:7002/127.0.0.1:7012
func Connect(addresses string) *Cluster {
	var shards [][]string
	for shard := range strings.SplitSeq(addresses, ",") {
		var urls []string
		for address := range strings.SplitSeq(shard, "/") {
			urls = append(urls, "http://"+address)
		}
		shards = append(shards, urls)
	}
	return New(shards)
}

func New(shards [][]string) *Cluster {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// The default keeps two idle connections to each host and closes the rest.
	transport.MaxIdleConnsPerHost = 64
	c := &Cluster{http: &http.Client{Transport: transport}, HedgeAfter: 10 * time.Millisecond}
	c.budget.tokens = most
	for _, urls := range shards {
		var replicas []*replica
		for _, url := range urls {
			replicas = append(replicas, &replica{url: url})
		}
		c.shards = append(c.shards, replicas)
	}
	return c
}
~~~

<!-- edit: coordinator/cluster/cluster.go -->
~~~go

// Search asks every shard, and returns the best n posts.
func (c *Cluster) Search(ctx context.Context, q Question, n int) ([]rank.Post, error) {
	found, err := c.scatter(ctx, q)
	if err != nil {
		return nil, err
	}
	var meaning, words [][]rank.Post
	for _, f := range found {
		meaning = append(meaning, f.Meaning)
		words = append(words, f.Words)
	}
	// Scores of one kind can be compared across shards. Only then come places.
	return rank.Fuse(n, rank.Merge(meaning, candidates), rank.Merge(words, candidates)), nil
}

func (c *Cluster) scatter(ctx context.Context, q Question) ([]Found, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel() // one failure fails the search, so the others can stop
	found := make([]Found, len(c.shards))
	failed := make(chan error, len(c.shards))
	for s, url := range c.shards {
		go func() {
			err := c.call(ctx, url+"/search", q, &found[s])
			if err != nil {
				err = fmt.Errorf("shard %d: %w", s, err)
			}
			failed <- err
		}()
	}
	for range c.shards {
		if err := <-failed; err != nil {
			return nil, err
		}
	}
	return found, nil
}

// Write sends each change to its shard. Changes to one post keep their order.
func (c *Cluster) Write(ctx context.Context, changes []Change) error {
~~~

Replace it with:

~~~go

// Search asks every shard, and returns the best n posts among those that answered,
// with a list of what's missing. It fails only if no shard answers.
func (c *Cluster) Search(ctx context.Context, q Question, n int) ([]rank.Post, []string, error) {
	found := make([]Found, len(c.shards))
	failed := make([]error, len(c.shards))
	var all sync.WaitGroup
	for s := range c.shards {
		all.Go(func() { found[s], failed[s] = c.ask(ctx, s, q) })
	}
	all.Wait()

	var meaning, words [][]rank.Post
	var missing []string
	for s, f := range found {
		if failed[s] != nil {
			missing = append(missing, fmt.Sprintf("shard %d", s))
			continue
		}
		if f.BehindMs > stale.Milliseconds() {
			missing = append(missing, fmt.Sprintf("latest of shard %d", s))
		}
		meaning = append(meaning, f.Meaning)
		words = append(words, f.Words)
	}
	if len(words) == 0 {
		return nil, nil, errors.Join(failed...)
	}
	// Scores of one kind can be compared across shards. Only then come places.
	return rank.Fuse(n, rank.Merge(meaning, candidates), rank.Merge(words, candidates)), missing, nil
}

// Write sends each change to its shard's leader. Changes to one post keep their order.
func (c *Cluster) Write(ctx context.Context, changes []Change) error {
~~~

<!-- edit: coordinator/cluster/cluster.go -->
~~~go
			}
			failed <- c.call(ctx, c.shards[s]+"/write", some, nil)
		}()
~~~

Replace it with:

~~~go
			}
			failed <- c.call(ctx, c.shards[s][0].url+"/write", some, nil)
		}()
~~~

- **One failed shard no longer cancels the others.** `Search` waits for all of them, and each is limited to 500 ms.
- **`latest of shard 2` is the honest way to use a copy** whose leader has gone quiet. It may be complete. Nobody can tell from here, so the client is told what isn't known.
- **You may not see your own write at once.** A search that starts right after "written" may be answered by the copy, which looks for news ten times a second. So `"missing":[]` promises the posts as they were a few seconds ago, not as they are now. Until this lesson only leaders answered, and that was free.
- **Writes still go to the leader only**, and are never sent twice behind your back. Repeating a write is the client's decision.

### Step 3: Test the moods of a replica

Update `coordinator/cluster/cluster_test.go`:

<!-- edit: coordinator/cluster/cluster_test.go -->
~~~go
	"slices"
	"strings"
	"sync"
~~~

Replace it with:

~~~go
	"slices"
	"sync"
~~~

<!-- edit: coordinator/cluster/cluster_test.go -->
~~~go
	fakes := make([]*fake, n)
	urls := make([]string, n)
	for i := range fakes {
~~~

Replace it with:

~~~go
	fakes := make([]*fake, n)
	urls := make([][]string, n)
	for i := range fakes {
~~~

<!-- edit: coordinator/cluster/cluster_test.go -->
~~~go
		t.Cleanup(server.Close)
		urls[i] = server.URL
	}
~~~

Replace it with:

~~~go
		t.Cleanup(server.Close)
		urls[i] = []string{server.URL}
	}
~~~

<!-- edit: coordinator/cluster/cluster_test.go -->
~~~go
	fakes[1].found.Words = []rank.Post{{ID: 4, Score: 1}}
	got, err := c.Search(t.Context(), Question{}, 3)
	if err != nil {
~~~

Replace it with:

~~~go
	fakes[1].found.Words = []rank.Post{{ID: 4, Score: 1}}
	got, _, err := c.Search(t.Context(), Question{}, 3)
	if err != nil {
~~~

<!-- edit: coordinator/cluster/cluster_test.go -->
~~~go
		t.Fatalf("post 4 scores %v, as if it were among the best: %v", got[2].Score, got)
	}
}

func TestOneFailureNamesTheShard(t *testing.T) {
	fakes, c := start(t, 3)
	fakes[1].status = http.StatusServiceUnavailable
	_, err := c.Search(t.Context(), Question{}, 3)
	if err == nil || !strings.HasPrefix(err.Error(), "shard 1: 503: too busy") {
		t.Fatalf("got %v", err)
	}
~~~

Replace it with:

~~~go
		t.Fatalf("post 4 scores %v, as if it were among the best: %v", got[2].Score, got)
	}
~~~

Create `coordinator/cluster/replica_test.go`:

<!-- file: coordinator/cluster/replica_test.go -->
~~~go
package cluster

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"switchyard/search/rank"
)

const never = time.Hour

// moody is a replica that can be slow or refuse.
type moody struct {
	url    string
	asked  atomic.Int32
	delay  atomic.Int64
	status atomic.Int32
	behind atomic.Int64
}

func newMoody(t *testing.T, post uint32) *moody {
	m := &moody{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.asked.Add(1)
		io.Copy(io.Discard, r.Body) // only then does Go notice if the caller leaves
		select {
		case <-time.After(time.Duration(m.delay.Load())):
		case <-r.Context().Done():
			return
		}
		if status := m.status.Load(); status != 0 {
			http.Error(w, "no", int(status))
			return
		}
		json.NewEncoder(w).Encode(Found{Words: []rank.Post{{ID: post, Score: 1}}, BehindMs: m.behind.Load()})
	}))
	t.Cleanup(server.Close)
	m.url = server.URL
	return m
}

// search returns the posts found and what's missing.
func search(t *testing.T, c *Cluster) ([]uint32, []string) {
	t.Helper()
	posts, missing, err := c.Search(t.Context(), Question{}, 10)
	if err != nil {
		t.Fatal(err)
	}
	var ids []uint32
	for _, post := range posts {
		ids = append(ids, post.ID)
	}
	slices.Sort(ids)
	return ids, missing
}

func TestAFrozenReplicaIsBeatenThenLeftAlone(t *testing.T) {
	frozen, good := newMoody(t, 1), newMoody(t, 1)
	frozen.delay.Store(int64(never))
	c := New([][]string{{frozen.url, good.url}})
	start := time.Now()
	for range 100 {
		if ids, missing := search(t, c); len(ids) != 1 || missing != nil {
			t.Fatalf("got %v, missing %v", ids, missing)
		}
	}
	if took := time.Since(start); took > limit {
		t.Errorf("100 searches took %v", took)
	}
	// Three to find out. A few more if this machine is slow itself.
	if extra := c.Stats.Extra.Load(); extra < 3 || extra > 10 {
		t.Errorf("%d extra requests, want about 3", extra)
	}
}

func TestADeadShardIsMissingAndAllDeadIsAnError(t *testing.T) {
	a, b := newMoody(t, 1), newMoody(t, 2)
	c := New([][]string{{a.url}, {b.url}})
	b.status.Store(500)
	for range 10 {
		if ids, missing := search(t, c); !slices.Equal(ids, []uint32{1}) || !slices.Equal(missing, []string{"shard 1"}) {
			t.Fatalf("got %v, missing %v", ids, missing)
		}
	}
	if asked := b.asked.Load(); asked > 4 {
		t.Errorf("a broken replica was asked %d times", asked)
	}
	a.status.Store(500)
	if _, _, err := c.Search(t.Context(), Question{}, 10); err == nil {
		t.Error("no shard answered, and that wasn't an error")
	}
}

func TestSecondRequestsStayRareWhenEverythingIsSlow(t *testing.T) {
	a, b := newMoody(t, 1), newMoody(t, 1)
	a.delay.Store(int64(5 * time.Millisecond))
	b.delay.Store(int64(5 * time.Millisecond))
	c := New([][]string{{a.url, b.url}})
	c.HedgeAfter = time.Millisecond
	for range 200 {
		search(t, c)
	}
	if extra := c.Stats.Extra.Load(); extra < 1 || extra > 30 {
		t.Errorf("%d extra requests for 200, want at most 10 and a tenth of 200", extra)
	}
}

func TestBusyIsNotBroken(t *testing.T) {
	a, b := newMoody(t, 1), newMoody(t, 1)
	c := New([][]string{{a.url, b.url}})
	for _, status := range []int32{503, 504, 400} {
		a.status.Store(status)
		b.status.Store(status)
		for range 5 {
			c.Search(t.Context(), Question{}, 10)
		}
	}
	a.status.Store(0)
	b.status.Store(0)
	for range 10 {
		if _, missing := search(t, c); missing != nil {
			t.Fatalf("missing %v, though both replicas are fine", missing)
		}
	}
}

func TestACopyThatMayLackChangesSaysSo(t *testing.T) {
	copied := newMoody(t, 1)
	c := New([][]string{{copied.url}})
	copied.behind.Store(4000)
	if _, missing := search(t, c); missing != nil {
		t.Errorf("missing %v after 4 s", missing)
	}
	copied.behind.Store(6000)
	if _, missing := search(t, c); !slices.Equal(missing, []string{"latest of shard 0"}) {
		t.Errorf("missing %v after 6 s", missing)
	}
}
~~~

Pass it all on to the client. Update `coordinator/api/api.go`:

<!-- edit: coordinator/api/api.go -->
~~~go
	mux.HandleFunc("POST /write", s.write)
	return mux
~~~

Replace it with:

~~~go
	mux.HandleFunc("POST /write", s.write)
	mux.HandleFunc("GET /stats", s.stats)
	return mux
~~~

<!-- edit: coordinator/api/api.go -->
~~~go
	}
	posts, err := s.cluster.Search(ctx, cluster.Question{
		Tenant: question.Tenant, Text: question.Text, Vector: vector,
~~~

Replace it with:

~~~go
	}
	posts, missing, err := s.cluster.Search(ctx, cluster.Question{
		Tenant: question.Tenant, Text: question.Text, Vector: vector,
~~~

<!-- edit: coordinator/api/api.go -->
~~~go
	answer.Posts = append(answer.Posts, posts...)
	reply(w, answer)
~~~

Replace it with:

~~~go
	answer.Posts = append(answer.Posts, posts...)
	answer.Missing = append(answer.Missing, missing...)
	reply(w, answer)
~~~

<!-- edit: coordinator/api/api.go -->
~~~go

func read(w http.ResponseWriter, r *http.Request, into any) bool {
~~~

Replace it with:

~~~go

func (s *service) stats(w http.ResponseWriter, _ *http.Request) {
	stats := &s.cluster.Stats
	reply(w, map[string]int64{
		"asked": stats.Asked.Load(), "extra": stats.Extra.Load(), "denied": stats.Denied.Load(),
	})
}

func read(w http.ResponseWriter, r *http.Request, into any) bool {
~~~

And in `coordinator/api/api_test.go`:

<!-- edit: coordinator/api/api_test.go -->
~~~go
	t.Cleanup(model.Close)
	c := cluster.New([]string{shard.URL})
	s.handler = Handler(c, embed.New(model.URL, 2, 200*time.Millisecond, 10))
~~~

Replace it with:

~~~go
	t.Cleanup(model.Close)
	c := cluster.New([][]string{{shard.URL}})
	s.handler = Handler(c, embed.New(model.URL, 2, 200*time.Millisecond, 10))
~~~

Update `coordinator/cmd/searchd/main.go`:

<!-- edit: coordinator/cmd/searchd/main.go -->
~~~go
	listen := flag.String("listen", "127.0.0.1:7000", "address to serve")
	shards := flag.String("shards", "", "the shards' addresses, in order: 127.0.0.1:7001,127.0.0.1:7002")
	model := flag.String("embed", "http://127.0.0.1:8098", "the embedding server")
~~~

Replace it with:

~~~go
	listen := flag.String("listen", "127.0.0.1:7000", "address to serve")
	shards := flag.String("shards", "", "the shards in order, each a leader and its copies: 127.0.0.1:7001/127.0.0.1:7011,127.0.0.1:7002/127.0.0.1:7012")
	model := flag.String("embed", "http://127.0.0.1:8098", "the embedding server")
~~~

<!-- edit: coordinator/cmd/searchd/main.go -->
~~~go
	keep := flag.Int("cache", 10_000, "questions whose vectors are remembered")
	flag.Parse()
~~~

Replace it with:

~~~go
	keep := flag.Int("cache", 10_000, "questions whose vectors are remembered")
	hedge := flag.Duration("hedge-after", 10*time.Millisecond, "how long to wait for a replica before asking another")
	flag.Parse()
~~~

<!-- edit: coordinator/cmd/searchd/main.go -->
~~~go
	c := cluster.Connect(*shards)
	server := &http.Server{
~~~

Replace it with:

~~~go
	c := cluster.Connect(*shards)
	c.HedgeAfter = *hedge
	server := &http.Server{
~~~

### Step 4: Load that doesn't wait

`judge` asks one question at a time. If a shard freezes for 100 ms, one question is slow, and the twenty that would have arrived meanwhile are never sent. The report would show one slow answer where users saw twenty-one. Core 02 calls this coordinated omission.

`fire` sends at fixed moments instead, and times each question from when it was *due*. Update `coordinator/cmd/searchctl/main.go`:

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
	"slices"
	"time"
~~~

Replace it with:

~~~go
	"slices"
	"strconv"
	"sync"
	"time"
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
  searchctl judge DATA_DIR ADDRESS       ask a coordinator the questions, in words
SHARDS is a list of addresses, in order: 127.0.0.1:7001,127.0.0.1:7002`
~~~

Replace it with:

~~~go
  searchctl judge DATA_DIR ADDRESS       ask a coordinator the questions, in words
  searchctl fire DATA_DIR ADDRESS RATE SECONDS   ask RATE a second, ready or not
SHARDS is a list of addresses, in order: 127.0.0.1:7001,127.0.0.1:7002`
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
		err = judge(args[1], args[2])
	default:
~~~

Replace it with:

~~~go
		err = judge(args[1], args[2])
	case len(args) == 5 && args[0] == "fire":
		err = fire(args[1], args[2], args[3], args[4])
	default:
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
			start := time.Now()
			found, err := c.Search(ctx, cluster.Question{
				Tenant: question.Forum, Text: question.Text, Vector: vectors[q],
~~~

Replace it with:

~~~go
			start := time.Now()
			found, missing, err := c.Search(ctx, cluster.Question{
				Tenant: question.Forum, Text: question.Text, Vector: vectors[q],
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
				return err
			}
~~~

Replace it with:

~~~go
				return err
			}
			if len(missing) > 0 {
				return fmt.Errorf("an incomplete answer can't be compared: no %v", missing)
			}
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go

func ask(address string, question api.Question) (answer api.Answer, err error) {
~~~

Replace it with:

~~~go

// fire sends questions at fixed moments, whether or not the earlier ones have been
// answered. Each is timed from the moment it was due, so one slow answer can't hide
// the ones that would have been held up behind it.
func fire(dir, address, rate, seconds string) error {
	perSecond, err := strconv.ParseFloat(rate, 64)
	if err != nil {
		return err
	}
	length, err := strconv.ParseFloat(seconds, 64)
	if err != nil {
		return err
	}
	questions, _, err := corpus.Read[corpus.Question](dir, "queries")
	if err != nil {
		return err
	}
	n := int(perSecond * length)
	times := make([]float64, n)
	answers := make([]api.Answer, n)
	failed := make([]error, n)
	var all sync.WaitGroup
	start := time.Now()
	for i := range n {
		due := start.Add(time.Duration(float64(i) / perSecond * float64(time.Second)))
		time.Sleep(time.Until(due))
		all.Go(func() {
			question := questions[i*7919%len(questions)] // mixes the forums
			answers[i], failed[i] = ask(address, api.Question{Tenant: question.Forum, Text: question.Text, N: 10})
			times[i] = time.Since(due).Seconds() * 1000
		})
	}
	all.Wait()
	missing, errs := make(map[string]int), 0
	for i, answer := range answers {
		if failed[i] != nil {
			errs++
		}
		for _, what := range answer.Missing {
			missing[what]++
		}
	}
	slices.Sort(times)
	fmt.Println("  sent   p50 ms   p99 ms   p99.9 ms   max ms   failed   missing")
	fmt.Printf("%6d   %6.1f   %6.1f   %8.1f   %6.1f   %6d   %v\n",
		n, times[n/2], times[n*99/100], times[n*999/1000], times[n-1], errs, missing)
	return nil
}

// Enough connections for many questions at once.
var client = &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 1000}}

func ask(address string, question api.Question) (answer api.Answer, err error) {
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
	}
	response, err := http.Post("http://"+address+"/search", "application/json", bytes.NewReader(body))
	if err != nil {
~~~

Replace it with:

~~~go
	}
	response, err := client.Post("http://"+address+"/search", "application/json", bytes.NewReader(body))
	if err != nil {
~~~

~~~bash
go -C coordinator vet ./... && go -C coordinator test -race ./...
go -C coordinator build -o ../searchctl ./cmd/searchctl
go -C coordinator build -o ../searchd ./cmd/searchd
~~~

<!-- run: test -z "$(gofmt -l coordinator)" && go -C coordinator vet ./... && go -C coordinator test -race ./... && go -C coordinator build -o ../searchctl ./cmd/searchctl && go -C coordinator build -o ../searchd ./cmd/searchd -->

### Step 5: Hiccups

Machines pause. A garbage collector runs, a disk stalls, a neighbour takes the processor. Create `lab/hiccup.py`, which does it on purpose:

<!-- file: lab/hiccup.py -->
~~~python
"""Freeze a shard's process for a tenth of every second, until Ctrl-C.

Usage: python3 lab/hiccup.py PORT
"""

import os
import signal
import subprocess
import sys
import time


def process(port: int) -> int:
    found = subprocess.run(
        ["pgrep", "-f", rf"^\S*vsd \S+ \S+ 127.0.0.1:{port}\b"], capture_output=True, text=True
    )
    if len(found.stdout.split()) != 1:
        raise SystemExit(f"no shard on port {port}")
    return int(found.stdout)


def main() -> None:
    pid = process(int(sys.argv[1]))
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        while True:
            time.sleep(0.9)
            os.kill(pid, signal.SIGSTOP)
            time.sleep(0.1)
            os.kill(pid, signal.SIGCONT)
    except KeyboardInterrupt:
        pass
    finally:
        os.kill(pid, signal.SIGCONT)


if __name__ == "__main__":
    main()
~~~

<!-- run: python3 -m py_compile lab/hiccup.py && rm -r lab/__pycache__ -->

Start the cluster, and **two** coordinators in front of it. One never asks twice:

~~~bash
python3 lab/cluster.py stores/pairs 4 7001 --copies            # first terminal
~~~

~~~bash
PAIRS=127.0.0.1:7001/127.0.0.1:7011,127.0.0.1:7002/127.0.0.1:7012,127.0.0.1:7003/127.0.0.1:7013,127.0.0.1:7004/127.0.0.1:7014
./searchd -shards $PAIRS &
./searchd -shards $PAIRS -listen 127.0.0.1:7009 -hedge-after 1h &
~~~

The model would hide what you're looking for, so let both coordinators remember every question first. Then send 200 a second to each while a copy of shard 1 hiccups:

~~~bash
./searchctl judge data 127.0.0.1:7000; ./searchctl judge data 127.0.0.1:7009
python3 lab/hiccup.py 7012 & HICCUP=$!
./searchctl fire data 127.0.0.1:7009 200 8
./searchctl fire data 127.0.0.1:7000 200 8
kill $HICCUP
~~~

One process out of eight is frozen for a tenth of the time. Before you look: what should p50 and p99 be without a second request?

~~~text
                      p50 ms   p99 ms   p99.9 ms   max ms
healthy, never          4.7      8.0        9.3      9.7
healthy, ask twice      4.9      7.9        9.6     10.0
hiccups, never          5.0     90.0      106.7    107.6
hiccups, ask twice      4.9      7.9       16.4     16.5
~~~

The hiccups hit about 5% of searches (a tenth of the time, for half the requests to that shard), so p50 can't see them and p99 is all they are. Asking twice brings p99 back to where it was. The price was **7 extra requests** in 6,400:

~~~bash
curl -s localhost:7000/stats
~~~

It's cheap because the breaker learns from it. After three lost races, that replica is left alone for the rest of the hiccup.

### Step 6: Frozen, then dead

Freeze the same copy for good, and fire at both again. Then let it go on, kill it, and fire at port 7000. Then kill its leader too, so shard 1 has nobody left:

~~~bash
kill -STOP $(pgrep -f '127.0.0.1:7012 copy')
# fire at 7009 and 7000
kill -CONT $(pgrep -f '127.0.0.1:7012 copy'); sleep 2
kill -9 $(pgrep -f '127.0.0.1:7012 copy')
# fire at 7000
kill -9 $(pgrep -f '384 127.0.0.1:7002')
# fire at 7000
~~~

~~~text
                          p50 ms   p99 ms   max ms   failed   missing
frozen, never               5.1    503.3    504.5        0   map[shard 1:49]
frozen, ask twice           4.8      7.9     17.0        0   map[]
copy dead, ask twice        4.8      8.1     42.4        0   map[]
shard 1 dead, ask twice     4.5      6.6      7.8        0   map[shard 1:1600]
~~~

- **Frozen, without a second request:** 49 of 1,600 searches waited out the full 500 ms, and came back incomplete. They had all set out before the first three gave up and the breaker opened. Without it, every second search would have ended like that.
- **A dead replica costs one slow moment.** The rest never notice.
- **A dead shard costs a quarter of the posts, and every answer says so.** The searches are even a little faster. A dashboard that shows only speed and errors would call this an improvement.

### Step 7: Break it: no budget

In `spend`, replace `b.tokens < 1` with `false`, so a second request is always allowed. The test says `200 extra requests for 200, want at most 10 and a tenth of 200`. Suppose that looked fine to you: build it, start it on port 7009, let both coordinators remember the questions, and raise the rate to 400 a second. Nothing is frozen, and nothing is dead.

~~~text
                    p50 ms    p99 ms   extra requests   shards missing
budget                 6.0      15.0               89                0
no budget            476.4    1005.4           11,727              713
budget                 6.2      32.7              103                0
no budget              8.1     182.1            3,391                0
~~~

(Two runs of each, in turn, with 12,800 first requests in each. If your machine is faster, raise the rate until the version with a budget begins to slow down.)

The two runs without a budget are very different from each other, and that's part of the lesson. It starts with chance: a few answers take more than 10 ms. Each brings a second request, which makes others slow, which brings more. **The cure for slowness became the cause of it.** Whether it tips over on a given day is luck. With a budget it can't.

Put it back, build again, and stop everything.

## Check it

~~~bash
go -C coordinator test -race ./...
~~~

With one replica of each shard frozen or dead, `searchctl judge` reports nothing failed, nothing missing, and an nDCG of 0.335.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| p99 with hiccups is about 90 ms on both | `-hedge-after` has no effect: is `HedgeAfter` set from the flag? |
| Many extra requests on a healthy cluster | 10 ms is too close to your normal time. Use a bit more than your p99 for one shard |
| `latest of shard 1` appears | That shard's leader is dead or frozen, and has been for over 5 seconds |
| The first `fire` is slow, the second isn't | The questions weren't remembered yet, so you measured the model |
| `address already in use` | A frozen process ignores `kill`. Send it `kill -CONT` first |

Next: [Break it under load](06-break-it-under-load.md).
