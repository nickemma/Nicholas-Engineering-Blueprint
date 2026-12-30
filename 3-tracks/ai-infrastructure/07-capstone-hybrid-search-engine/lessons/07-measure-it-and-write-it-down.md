# 07 Measure it and write it down

> Hybrid search engine capstone · Week 3 · Time: ~7 h · Builds on: 05, 06, Core 02

## The problem

"How many searches a second can it take?" You'll be asked that first, and you can't answer yet. You know that it survives broken machines. You don't know what happens when nothing is broken and there are simply too many people.

And everything you know is in your head and your terminal's history. Nobody can review that.

## The mental model

~~~text
 answers that are                              with a limit
 complete, per second        ┌──────────────────────────────────────  takes what it can,
          ▲               ╱  ·                                         refuses the rest
          │            ╱        ·
          │         ╱             ·
          │      ╱                   · · · · · · · · · · · · · · · ·  without one: works hard
          │   ╱                                                        on answers that come too late
          └──────────────────┴──────────────────────────────────────▶ asked per second
                       the most it can do
~~~

| Term | Meaning here |
|---|---|
| **Capacity** | The most requests a second that it answers well |
| **Goodput** | Answers that were worth having: complete, and in time |
| **Congestion collapse** | More requests in, *fewer* good answers out |
| **Little's law** | Work in progress = arrivals per second × seconds each one takes |

## The pattern

**Limit the work in progress, wherever something can run out.** A system without a limit accepts everything and finishes it late. It works at full power, and does nobody any good.

## Build it

### Step 1: Predict

Before you measure, write down your guesses:

1. Which runs out first, the model or the shards?
2. At how many searches a second?
3. When it runs out, what will the client see: slow answers, refusals, or incomplete ones?

### Step 2: Every question is new

Start the cluster with copies and the embedding server. Then start `searchd` so that it remembers only one question, which makes every search need the model:

~~~bash
./searchd -shards $PAIRS -cache 1 2> searchd.log &
for rate in 50 100 150 200 300; do ./searchctl fire data 127.0.0.1:7000 $rate 6; done
~~~

~~~text
  rate   p50 ms   p99 ms   failed   missing
    50     14.3     20.9        0   map[]
   100     18.8    157.0        0   map[meaning:119]
   150     26.2     91.0        0   map[]
   200    135.2    197.1        0   map[meaning:349]
   300      4.4    183.0        0   map[meaning:1580]
~~~

Look at 300: p50 is **4.4 ms**, faster than at 50. A dashboard would call that excellent. But of 1,800 answers, 1,580 had no search by meaning. They were quick because they were worse.

Now count what's worth having. At 150 a second, all 150 used the model. At 300, it was (1,800 - 1,580) / 6 s = **37 a second**. Twice the questions, and a quarter of the good answers. Why?

<details>
<summary>Answer</summary>

The model can do about 150 a second here. At 300, they queue up inside its server. Soon the queue is longer than the 150 ms limit, so nearly every question gives up just before its turn. The model still computes vectors, one after another, for people who have left.

Then the breaker opens, the queue empties, one request a second tries, and it starts over.

</details>

### Step 3: Limit what the model works on

How many should be in progress? Little's law: 150 a second × 0.08 s each = 12. With 12 at once, each takes about 80 ms, which is inside the limit. The 13th wouldn't make it, so it's better off knowing at once.

Update `coordinator/embed/embed.go`:

<!-- edit: coordinator/embed/embed.go -->
~~~go

// ErrResting means the server has been failing, and wasn't asked.
var ErrResting = errors.New("the embedding server is failing")
~~~

Replace it with:

~~~go

// Both mean that the server wasn't asked.
var (
	ErrResting = errors.New("the embedding server is failing")
	ErrFull    = errors.New("the embedding server has enough to do")
)

// Questions the server may be working on at once. It takes no longer to answer one
// than to answer all of these. Any more would wait, and then all would be late.
const atOnce = 12
~~~

<!-- edit: coordinator/embed/embed.go -->
~~~go
	cache   *cache
}
~~~

Replace it with:

~~~go
	cache   *cache
	slots   chan struct{}
}
~~~

<!-- edit: coordinator/embed/embed.go -->
~~~go
	return &Server{
		url: url, dim: dim, limit: limit, cache: newCache(keep),
		http: &http.Client{Transport: transport},
~~~

Replace it with:

~~~go
	return &Server{
		url: url, dim: dim, limit: limit, cache: newCache(keep), slots: make(chan struct{}, atOnce),
		http: &http.Client{Transport: transport},
~~~

<!-- edit: coordinator/embed/embed.go -->
~~~go
		return vector, nil
	}
~~~

Replace it with:

~~~go
		return vector, nil
	}
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	default:
		return nil, ErrFull
	}
~~~

And its test, `coordinator/embed/embed_test.go`:

<!-- edit: coordinator/embed/embed_test.go -->
~~~go
	"strings"
	"sync/atomic"
~~~

Replace it with:

~~~go
	"strings"
	"sync"
	"sync/atomic"
~~~

<!-- edit: coordinator/embed/embed_test.go -->
~~~go
		t.Errorf("a remembered question needs no server: %v", err)
	}
}
~~~

Replace it with:

~~~go
		t.Errorf("a remembered question needs no server: %v", err)
	}
}

func TestQuestionsTheServerHasNoRoomForDoWithout(t *testing.T) {
	f := start(t)
	f.hang.Store(true)
	server := New(f.URL, 2, 300*time.Millisecond, 10)
	var waiting sync.WaitGroup
	for range atOnce {
		waiting.Go(func() { server.Question(t.Context(), "a") })
	}
	for f.asked.Load() < atOnce {
		time.Sleep(time.Millisecond)
	}
	begin := time.Now()
	if _, err := server.Question(t.Context(), "b"); !errors.Is(err, ErrFull) {
		t.Errorf("got %v, want ErrFull", err)
	}
	if took := time.Since(begin); took > 100*time.Millisecond {
		t.Errorf("it waited %v to be told", took)
	}
	waiting.Wait()
	if len(server.slots) != 0 {
		t.Errorf("%d slots were never given back", len(server.slots))
	}
}
~~~

`ErrFull` comes before the breaker is asked, and isn't reported to it. The server is busy, not broken.

### Step 4: Every question is known

Now take the model out of the picture. Start `searchd` with its usual cache, run `judge` once so it remembers every question, and go higher:

~~~bash
./searchctl judge data 127.0.0.1:7000
for rate in 300 400 500 600 800; do ./searchctl fire data 127.0.0.1:7000 $rate 6; done
~~~

~~~text
  rate   p50 ms    p99 ms   failed   missing
   300      5.4      10.8        0   map[]
   400      6.0      55.8        0   map[]
   500     12.4     313.5        0   map[]
   600    444.8     990.6       14   map[shard 0:229 shard 1:298 shard 2:186 shard 3:308]
   800    617.6    1126.3      501   map[shard 0:1155 shard 1:1136 shard 2:1176 shard 3:1048]
~~~

The shards are full a little over 500 a second. Past that, p50 goes from 12 ms to 445 ms, and nothing is dead, yet answers come back without shards. Everybody was let in, so everybody was late.

### Step 5: Limit what the front lets in

Each shard already has a limit, from lesson 01. Why isn't it enough? Because the search has been accepted by then. With three shards done and one refusing, the work of three is wasted, and the client gets an incomplete answer. **Refuse at the front, before any work is done.**

Update `coordinator/api/api.go`:

<!-- edit: coordinator/api/api.go -->
~~~go
	"net/http"
	"time"
~~~

Replace it with:

~~~go
	"net/http"
	"sync/atomic"
	"time"
~~~

<!-- edit: coordinator/api/api.go -->
~~~go
	most        = 50   // results of a search, and changes in a write
)
~~~

Replace it with:

~~~go
	most        = 50   // results of a search, and changes in a write
	atOnce      = 32   // searches in progress; the next is refused
)
~~~

<!-- edit: coordinator/api/api.go -->
~~~go
	embed   *embed.Server
}

func Handler(c *cluster.Cluster, e *embed.Server) http.Handler {
	s := &service{c, e}
	mux := http.NewServeMux()
~~~

Replace it with:

~~~go
	embed   *embed.Server
	slots   chan struct{}
	refused atomic.Int64
}

func Handler(c *cluster.Cluster, e *embed.Server) http.Handler {
	s := &service{cluster: c, embed: e, slots: make(chan struct{}, atOnce)}
	mux := http.NewServeMux()
~~~

<!-- edit: coordinator/api/api.go -->
~~~go
	}
	ctx, cancel := context.WithTimeout(r.Context(), searchLimit)
~~~

Replace it with:

~~~go
	}
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	default:
		// Better one refusal now than everybody late, and then incomplete.
		s.refused.Add(1)
		w.Header().Set("Retry-After", "1")
		http.Error(w, "too many searches", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), searchLimit)
~~~

<!-- edit: coordinator/api/api.go -->
~~~go
		answer.Missing = append(answer.Missing, "meaning")
		if !errors.Is(err, embed.ErrResting) {
			slog.Warn("searching by words only", "error", err)
~~~

Replace it with:

~~~go
		answer.Missing = append(answer.Missing, "meaning")
		if !errors.Is(err, embed.ErrResting) && !errors.Is(err, embed.ErrFull) {
			slog.Warn("searching by words only", "error", err)
~~~

<!-- edit: coordinator/api/api.go -->
~~~go
		"asked": stats.Asked.Load(), "extra": stats.Extra.Load(), "denied": stats.Denied.Load(),
	})
~~~

Replace it with:

~~~go
		"asked": stats.Asked.Load(), "extra": stats.Extra.Load(), "denied": stats.Denied.Load(),
		"refused": s.refused.Load(),
	})
~~~

And `coordinator/api/api_test.go`:

<!-- edit: coordinator/api/api_test.go -->
~~~go
	shardDown atomic.Bool
	embedDown atomic.Bool
~~~

Replace it with:

~~~go
	shardDown atomic.Bool
	shardHeld chan struct{} // if set, the shard answers once this is closed
	searching atomic.Int32
	embedDown atomic.Bool
~~~

<!-- edit: coordinator/api/api_test.go -->
~~~go
		body, _ := io.ReadAll(r.Body)
		s.sent = string(body)
~~~

Replace it with:

~~~go
		body, _ := io.ReadAll(r.Body)
		if s.shardHeld != nil {
			s.searching.Add(1)
			<-s.shardHeld
			io.WriteString(w, `{"meaning":[],"words":[]}`)
			return
		}
		s.sent = string(body)
~~~

<!-- edit: coordinator/api/api_test.go -->
~~~go
		t.Errorf("a shard was sent %s", s.sent)
	}
}
~~~

Replace it with:

~~~go
		t.Errorf("a shard was sent %s", s.sent)
	}
}

func TestOneSearchTooManyIsRefusedAtOnce(t *testing.T) {
	s := start(t)
	s.shardHeld = make(chan struct{})
	question := `{"tenant":"ada","text":"disk"}`
	s.call("/search", `{"tenant":"ada","text":""}`) // doesn't take a place
	codes := make(chan int, atOnce)
	for range atOnce {
		go func() {
			status, _ := s.call("/search", question)
			codes <- status
		}()
	}
	for s.searching.Load() < atOnce {
		time.Sleep(time.Millisecond)
	}
	if status, body := s.call("/search", question); status != 503 || body != "too many searches" {
		t.Errorf("%d %s", status, body)
	}
	close(s.shardHeld)
	for range atOnce {
		if status := <-codes; status != 200 {
			t.Errorf("a search that was let in got %d", status)
		}
	}
	if status, _ := s.call("/search", question); status != 200 {
		t.Errorf("%d, though nobody is searching", status)
	}
}
~~~

32 at once, at 500 a second, is at most 64 ms of waiting. That's Little's law again, the other way round.

~~~bash
go -C coordinator vet ./... && go -C coordinator test -race ./...
go -C coordinator build -o ../searchd ./cmd/searchd
~~~

<!-- run: test -z "$(gofmt -l coordinator)" && go -C coordinator vet ./... && go -C coordinator test -race ./... && go -C coordinator build -o ../searchd ./cmd/searchd -->

### Step 6: Measure again

Repeat both runs, and work out the good answers per second. On the reference machine, new questions, two runs of each version:

~~~text
                   searches by meaning, per second
 asked per second       no limit        12 at once
              150      150   150         132   149
              200      142    45         126   149
              300       37    25         139   144
~~~

And remembered ones:

~~~text
              no limit                                32 at once
  rate   p50 ms    p99 ms   incomplete   failed   p50 ms   p99 ms   incomplete   refused
   500     12.4     313.5            0        0     10.9     76.8            0        23
   600    444.8     990.6   308 to 1021      14     55.5    125.9            0       590
   800    617.6    1126.3  1176 to 3799     501     49.3    120.1            0      1619
~~~

(An answer can lack more than one shard, so the number of incomplete answers is between the largest count and their sum.)

At 800 a second, 1,619 of 4,800 searches are now refused, at once, with `Retry-After`. The other 3,181 are complete, which is 530 a second, within 126 ms. **Refusing some made it possible to serve the rest.** The limit isn't free: near the edge, at 150, a burst sometimes finds all 12 places taken, and a few questions do without the model that might have made it.

### Step 7: Know where you stand

A few more numbers belong in a report. Take your own:

| Question | How | Here |
|---|---|---|
| How long does one write take? | 200 single writes with `curl -w '%{time_total}'`, sorted | median 19 ms, p99 82 ms: one embedding and one `fsync` |
| How fast is bulk loading? | `searchctl load`, vectors ready | 3,770 posts/s with copies, 5,660 without |
| How much memory? | `ps -C vsd -o rss=` | about 125 MB for each of 8, for 30,000 posts each |
| How much disk? | `du -sh stores/pairs` | 582 MB for 119,961 posts, twice |

And one that matters more than all of them: **everything ran on one laptop.** Eight shards, the model, the coordinator and the load generator shared one processor. On separate machines the shards wouldn't compete with each other or with the model, and there'd be a real network with real delays. So don't write "it can do 500 searches a second". Write "all of it together, on one 8-core laptop, did 500".

### Step 8: Choose the targets

The gate runs on machines you've never seen, so it can't check milliseconds against yours. These targets hold anywhere, because being wrong means a different *kind* of number:

| Target | Measured here | Without the feature |
|---|---|---|
| Four shards within 0.02 nDCG of one, on the gate's collection | 0.011 better | Fused per shard: 0.241 worse (0.017 on the real corpus) |
| Copies give their leaders' answers | 100% | Any difference is a bug |
| A frozen replica: nothing missing, p99 < 250 ms | 7.9 ms | 503 ms |
| Extra requests ≤ 10% + 10 | 5 in 1,600 | Unlimited |
| A dead shard: every answer names it, none fails | 1,600 of 1,600 | All fail |
| Too many searches: some refused, the rest complete | 1,619 refused, 0 incomplete | Incomplete answers for most |

### Step 9: Write it down

Create `results/README.md` with your own numbers: the machine, the commands, the tables from this lesson and lessons 02, 05 and 06, and for each one a sentence on what it doesn't show.

Then open the `DESIGN.md` that you wrote before lesson 01. Don't rewrite it to look clever. Fill in **What changed**: what you had planned, what you did instead, and which measurement or failure changed your mind. These are worth a paragraph each:

- **Who combines the lists**, and what fusing on each shard cost.
- **Word counts for each shard.** Did you plan to share them? What did measuring say?
- **What an incomplete answer looks like** to a client.
- **What happens when a leader dies**, and why a person decides.
- **Known limits.** At least: an old write that comes back (lesson 06), confirmed writes lost with a leader's disk (04), a tenant that anyone can claim to be (03), and a number of shards that can't change (02).
- **What you'd do next** for ten times the posts, and for ten times the searches. They're different answers. More posts need more shards. More searches need more copies, and the model first.

Read the finished document as if you'd never seen the code. If you can't tell from it what the system promises on a bad day, neither can your reviewer.

## Check it

- `go -C coordinator test -race ./...` passes.
- At twice the rate your machine can take, `fire` reports `map[]` for missing, and p99 is under half a second.
- `results/README.md` exists, and `DESIGN.md` has a **What changed** section that names at least one thing you got wrong.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| Even the lowest rate misses `meaning` | Your model needs over 150 ms. Raise `-embed-limit`, or give the server fewer threads if the shards are starved |
| Results jump around between runs | Something else is running, or the laptop is hot. Alternate the versions, and wait a minute between runs |
| Refusals at a low rate | A slow answer holds its place. What's slow? Look at the model first |
| `fire` itself is slow | It shares the machine. Above some rate you're measuring the load generator |

Next: [Run the gate](08-run-the-gate.md).
