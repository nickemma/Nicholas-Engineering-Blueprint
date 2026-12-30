# 02 Scatter and gather

> Hybrid search engine capstone · Week 1 · Time: ~6 h · Builds on: 01, AI 06 lesson 07

## The problem

One shard holds everything, and one machine only gets so big. So split the posts over four. Now no single process can answer a question. Someone has to ask all four, wait, and combine what comes back, and the client should never notice.

Each shard returns two lists, by meaning and by words. That leaves a choice that looks harmless: who combines the two?

## The mental model

~~~text
                    ┌─▶ shard 0 ─▶ meaning, words ─┐
 question ─▶ ask ───┼─▶ shard 1 ─▶ meaning, words ─┼─▶ merge the 4 meaning lists, by score ─┐
 (scatter)   all 4  ├─▶ shard 2 ─▶ meaning, words ─┤                                        ├─▶ fuse, by place ─▶ 10
                    └─▶ shard 3 ─▶ meaning, words ─┘   merge the 4 words lists, by score   ─┘
                                                       (gather)
~~~

| Term | Meaning here |
|---|---|
| **Shard** | One part of the posts. Every post is in exactly one |
| **Home** | The shard a post belongs to |
| **Scatter and gather** | Ask every shard at the same time, then combine the answers |
| **Merge** | Combine lists whose scores mean the same thing, by score |
| **Fuse** | Combine lists whose scores don't, by place |

Two ways to choose a post's home:

| | By tenant | By a hash of its id |
|---|---|---|
| A search asks | One shard | Every shard |
| A tenant with half the posts | Fills one shard, and can't be split | Is spread evenly |
| One slow shard hurts | Its own tenants | Everybody |

This capstone hashes the id. The biggest forum here has 40% of the posts, and a tenant that outgrows a machine is a problem you can't fix later without moving everything. The price is in the last row, and lesson 05 is about paying it.

## The pattern

**Combine at the level where the numbers can be compared.** Scores of one kind mean the same on every shard, so merge them by score. A place in a list means nothing outside that list, so turn scores into places only once, when all the lists are complete.

## Build it

### Step 1: Fuse by hand

Two shards, and a question about disks. Shard 0 holds everything relevant, and shard 1 has nothing useful:

| | Best by meaning | Best by words |
|---|---|---|
| Shard 0 | post 1 (0.9), post 2 (0.8), post 3 (0.7) | post 2 (12), post 1 (11) |
| Shard 1 | post 4 (0.1) | post 4 (1) |

First place is worth 1/61 and second 1/62. Which post comes first if each shard fuses its own two lists, and the coordinator merges the results?

<details>
<summary>Answer</summary>

**Post 4**, the worst one. It's first in both of shard 1's lists, so it gets 2/61 = 0.0328. Posts 1 and 2 each have a first and a second place, 1/61 + 1/62 = 0.0325. Being the best of a bad lot counted as much as being the best.

Merge first, and post 4 is fourth by meaning and third by words: 1/64 + 1/63 = 0.0315, behind both.

</details>

### Step 2: Merge and fuse in Go

The coordinator does no heavy computing. It waits for other processes, many at a time, which is what Go is good at. Create `coordinator/go.mod`:

<!-- file: coordinator/go.mod -->
~~~text
module switchyard/search

go 1.26
~~~

Create `coordinator/rank/rank.go`:

<!-- file: coordinator/rank/rank.go -->
~~~go
// Package rank combines ranked lists, and judges the result.
package rank

import (
	"cmp"
	"math"
	"math/rand/v2"
	"slices"
)

// Post is one result. A higher score is better, and a lower ID wins a tie.
type Post struct {
	ID    uint32  `json:"id"`
	Title string  `json:"title"`
	Score float32 `json:"score"`
}

func better(a, b Post) int {
	return cmp.Or(cmp.Compare(b.Score, a.Score), cmp.Compare(a.ID, b.ID))
}

// Merge returns the best n of several lists whose scores mean the same thing.
func Merge(lists [][]Post, n int) []Post {
	all := slices.Concat(lists...)
	slices.SortFunc(all, better)
	return all[:min(n, len(all))]
}

// Fuse combines lists whose scores mean different things, by place alone. It's
// the reciprocal rank fusion of AI 06 lesson 07.
func Fuse(n int, lists ...[]Post) []Post {
	const soften = 60
	at := map[uint32]int{}
	var all []Post
	for _, list := range lists {
		for place, post := range list {
			i, seen := at[post.ID]
			if !seen {
				i = len(all)
				at[post.ID] = i
				all = append(all, Post{ID: post.ID, Title: post.Title})
			}
			all[i].Score += 1 / float32(soften+1+place)
		}
	}
	slices.SortFunc(all, better)
	return all[:min(n, len(all))]
}

// NDCG says how well an answer's first ten match the posts people marked as
// relevant. 1 means every place that could hold one does.
func NDCG(answer []Post, relevant []uint32) float64 {
	worth := func(place int) float64 { return 1 / math.Log2(float64(place)+2) }
	var got, best float64
	for place, post := range answer[:min(10, len(answer))] {
		if slices.Contains(relevant, post.ID) {
			got += worth(place)
		}
	}
	for place := range min(10, len(relevant)) {
		best += worth(place)
	}
	if best == 0 {
		return 0
	}
	return got / best
}

func Mean(values []float64) float64 {
	var sum float64
	for _, v := range values {
		sum += v
	}
	return sum / float64(max(1, len(values)))
}

// Gain is how much better b is than a, question by question, with a range that
// holds the middle 95% of the gains found by drawing the questions again.
func Gain(a, b []float64) (mean, low, high float64) {
	const draws = 2000
	rng := rand.New(rand.NewPCG(1, 1))
	means := make([]float64, draws)
	for d := range means {
		for range a {
			i := rng.IntN(len(a))
			means[d] += (b[i] - a[i]) / float64(len(a))
		}
	}
	slices.Sort(means)
	return Mean(b) - Mean(a), means[draws*25/1000], means[draws*975/1000]
}
~~~

`Merge` and `Fuse` look alike. `Merge` reads scores and `Fuse` never does. `NDCG` and `Gain` are AI 06 lesson 07's, written again so the judge doesn't depend on what it's judging.

Create `coordinator/rank/rank_test.go`:

<!-- file: coordinator/rank/rank_test.go -->
~~~go
package rank

import (
	"math"
	"math/rand/v2"
	"slices"
	"testing"
)

func ids(posts []Post) []uint32 {
	var out []uint32
	for _, p := range posts {
		out = append(out, p.ID)
	}
	return out
}

func TestSplittingAListChangesNothing(t *testing.T) {
	rng := rand.New(rand.NewPCG(1, 2))
	for range 200 {
		// Few different scores, so there are many ties.
		var all []Post
		parts := make([][]Post, 4)
		for id := range uint32(60) {
			post := Post{ID: id, Score: float32(rng.IntN(8))}
			all = append(all, post)
			s := rng.IntN(4)
			parts[s] = append(parts[s], post)
		}
		whole := Merge([][]Post{all}, 10)
		// A shard sends only its best ten, and that has to be enough.
		for s := range parts {
			parts[s] = Merge([][]Post{parts[s]}, 10)
		}
		if got := Merge(parts, 10); !slices.Equal(got, whole) {
			t.Fatalf("four parts gave %v, one list %v", ids(got), ids(whole))
		}
	}
}

func TestFuseMatchesTheRustStore(t *testing.T) {
	// The same case as in vsearch/src/judge.rs.
	a := []Post{{ID: 7}, {ID: 1, Title: "one"}, {ID: 2}}
	b := []Post{{ID: 8}, {ID: 1, Title: "one"}, {ID: 3}}
	got := Fuse(3, a, b)
	if !slices.Equal(ids(got), []uint32{1, 7, 8}) || got[0].Title != "one" {
		t.Fatalf("got %v", got)
	}
	want := float32(1)/62 + float32(1)/62
	if got[0].Score != want {
		t.Fatalf("score %v, want %v", got[0].Score, want)
	}
}

func TestNDCGByHand(t *testing.T) {
	answer := []Post{{ID: 4}, {ID: 9}, {ID: 5}}
	want := (1 + 0.5) / (1 + 1/math.Log2(3) + 0.5)
	if got := NDCG(answer, []uint32{4, 5, 6}); math.Abs(got-want) > 1e-12 {
		t.Fatalf("got %v, want %v", got, want)
	}
}
~~~

The first test is the promise that makes sharding possible: cut a list into four, take the best ten of each, and merging them gives the best ten of the whole. Think about why ten from each is always enough.

### Step 3: Ask every shard

Create `coordinator/cluster/cluster.go`:

<!-- file: coordinator/cluster/cluster.go -->
~~~go
// Package cluster talks to the shards.
package cluster

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"switchyard/search/rank"
)

// Candidates a shard hands back to be combined, and as many as each list keeps.
const candidates = 100

// Question is what a shard is asked. Vector is nil when there isn't one.
type Question struct {
	Tenant string    `json:"tenant"`
	Text   string    `json:"text"`
	Vector []float32 `json:"vector"`
}

// Found is what a shard answers: two lists whose scores can't be compared.
type Found struct {
	Meaning []rank.Post `json:"meaning"`
	Words   []rank.Post `json:"words"`
}

// Post is a post to store.
type Post struct {
	ID     uint32    `json:"id"`
	Tenant string    `json:"tenant"`
	Title  string    `json:"title"`
	Body   string    `json:"body"`
	Vector []float32 `json:"vector"`
}

// Change is one write: a post to put, or the ID of one to delete.
type Change struct {
	Put    *Post   `json:"put,omitempty"`
	Delete *uint32 `json:"delete,omitempty"`
}

func (c Change) id() uint32 {
	if c.Put != nil {
		return c.Put.ID
	}
	return *c.Delete
}

// Refused is an answer other than 200.
type Refused struct {
	Status  int
	Message string
}

func (r *Refused) Error() string { return fmt.Sprintf("%d: %s", r.Status, r.Message) }

// Cluster is every shard, in order. A post's shard never changes, so neither may
// their number.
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

// home is the shard a post belongs to. IDs are handed out in order and forum by
// forum, so they're hashed to spread every tenant over every shard.
func home(id uint32, shards int) int {
	hash := fnv.New32a()
	hash.Write(binary.LittleEndian.AppendUint32(nil, id))
	return int(hash.Sum32() % uint32(shards))
}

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
	byShard := make([][]Change, len(c.shards))
	for _, change := range changes {
		s := home(change.id(), len(c.shards))
		byShard[s] = append(byShard[s], change)
	}
	failed := make(chan error, len(c.shards))
	for s, some := range byShard {
		go func() {
			if len(some) == 0 {
				failed <- nil
				return
			}
			failed <- c.call(ctx, c.shards[s]+"/write", some, nil)
		}()
	}
	var first error
	for range c.shards {
		if err := <-failed; err != nil && first == nil {
			first = err
		}
	}
	return first
}

// call posts a request and reads the answer into out, unless out is nil.
func (c *Cluster) call(ctx context.Context, url string, in, out any) error {
	body, err := json.Marshal(in)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	if deadline, ok := ctx.Deadline(); ok {
		left := time.Until(deadline).Milliseconds()
		request.Header.Set("X-Budget-Ms", strconv.FormatInt(max(0, left), 10))
	}
	response, err := c.http.Do(request)
	if err != nil {
		return err
	}
	// Read to the end, so the connection can be used again.
	defer response.Body.Close()
	answer, err := io.ReadAll(response.Body)
	if err != nil {
		return err
	}
	if response.StatusCode != http.StatusOK {
		return &Refused{Status: response.StatusCode, Message: string(answer)}
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(answer, out)
}
~~~

- **`home` hashes the id and never looks at anything else.** Everyone who knows an id can work out its shard, so no table has to be kept. The price is that the number of shards is fixed. Core 07 lesson 10 showed how consistent hashing softens that.
- **Connections are kept.** Go keeps two idle connections to each host unless told otherwise. With more searches than that at once, it would open and close one for nearly every request.
- **The deadline travels.** `X-Budget-Ms` is worked out from the context at the moment of sending, so a shard knows how long it has.
- **A write goes to one shard, a search to all.** Changes to the same post stay in order, because they have the same home and go in the same request.

For now, one failed shard fails the whole search. Lesson 05 does better.

Create `coordinator/cluster/cluster_test.go`:

<!-- file: coordinator/cluster/cluster_test.go -->
~~~go
package cluster

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"switchyard/search/rank"
)

// fake is a shard that remembers its changes and answers with fixed lists.
type fake struct {
	mu      sync.Mutex
	changes []Change
	found   Found
	status  int
}

func (f *fake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.status != 0 {
		http.Error(w, "too busy", f.status)
		return
	}
	if r.URL.Path == "/write" {
		var changes []Change
		if err := json.NewDecoder(r.Body).Decode(&changes); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		f.changes = append(f.changes, changes...)
	}
	json.NewEncoder(w).Encode(f.found)
}

func start(t *testing.T, n int) ([]*fake, *Cluster) {
	fakes := make([]*fake, n)
	urls := make([]string, n)
	for i := range fakes {
		fakes[i] = &fake{}
		server := httptest.NewServer(fakes[i])
		t.Cleanup(server.Close)
		urls[i] = server.URL
	}
	return fakes, New(urls)
}

func TestSearchMergesEachKindBeforeFusing(t *testing.T) {
	fakes, c := start(t, 2)
	// Shard 1 has nothing good. Its best is worse than all of shard 0's.
	fakes[0].found.Meaning = []rank.Post{{ID: 1, Score: 0.9}, {ID: 2, Score: 0.8}, {ID: 3, Score: 0.7}}
	fakes[1].found.Meaning = []rank.Post{{ID: 4, Score: 0.1}}
	fakes[0].found.Words = []rank.Post{{ID: 2, Score: 12}, {ID: 1, Score: 11}}
	fakes[1].found.Words = []rank.Post{{ID: 4, Score: 1}}
	got, err := c.Search(t.Context(), Question{}, 3)
	if err != nil {
		t.Fatal(err)
	}
	var ids []uint32
	for _, post := range got {
		ids = append(ids, post.ID)
	}
	if !slices.Equal(ids, []uint32{1, 2, 4}) {
		t.Fatalf("got %v, want 1 and 2, then 4", ids)
	}
	if got[2].Score > got[1].Score*0.99 {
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
}

func TestEveryPostHasOneHomeAndHomesFillEvenly(t *testing.T) {
	fakes, c := start(t, 4)
	var changes []Change
	for id := range uint32(4000) {
		changes = append(changes, Change{Put: &Post{ID: id, Title: fmt.Sprint(id)}})
	}
	for id := range uint32(400) {
		changes = append(changes, Change{Delete: &id})
	}
	if err := c.Write(t.Context(), changes); err != nil {
		t.Fatal(err)
	}
	seen := map[uint32]int{}
	for s, f := range fakes {
		puts := 0
		for _, change := range f.changes {
			if change.Put != nil {
				seen[change.Put.ID]++
				puts++
			} else if !slices.ContainsFunc(f.changes, func(c Change) bool { return c.Put != nil && c.Put.ID == *change.Delete }) {
				t.Fatalf("shard %d was told to delete %d, which it never had", s, *change.Delete)
			}
		}
		if puts < 900 || puts > 1100 {
			t.Errorf("shard %d has %d of 4000 posts", s, puts)
		}
	}
	for id := range uint32(4000) {
		if seen[id] != 1 {
			t.Fatalf("post %d was stored %d times", id, seen[id])
		}
	}
}
~~~

The first test is Step 1, with numbers. The last one checks that each of 4,000 posts is stored once, that a delete goes where its post went, and that no shard has much more than its share.

### Step 4: Read the corpus, load it, and judge

Create `coordinator/corpus/corpus.go`, which reads AI 06's files:

<!-- file: coordinator/corpus/corpus.go -->
~~~go
// Package corpus reads the files AI 06 lesson 01 made.
package corpus

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"io"
	"math"
	"os"
	"path/filepath"
)

type Post struct {
	ID    uint32 `json:"id"`
	Forum string `json:"forum"`
	Title string `json:"title"`
	Text  string `json:"text"`
}

type Question struct {
	Forum    string   `json:"forum"`
	Text     string   `json:"text"`
	Relevant []uint32 `json:"relevant"`
}

// Read returns a file's records with the vector for each.
func Read[T any](dir, name string) ([]T, [][]float32, error) {
	vectors, err := readVectors(filepath.Join(dir, name+".vec"))
	if err != nil {
		return nil, nil, err
	}
	file, err := os.Open(filepath.Join(dir, name+".jsonl"))
	if err != nil {
		return nil, nil, err
	}
	defer file.Close()
	var records []T
	for lines := json.NewDecoder(bufio.NewReader(file)); ; {
		var record T
		if err := lines.Decode(&record); err == io.EOF {
			break
		} else if err != nil {
			return nil, nil, err
		}
		records = append(records, record)
	}
	if len(records) != len(vectors) {
		return nil, nil, fmt.Errorf("%s: %d records but %d vectors", name, len(records), len(vectors))
	}
	return records, vectors, nil
}

// readVectors reads the format of corpus/vecfile.py: "SWV1", the vectors' length,
// their count, the numbers, and a checksum.
func readVectors(path string) ([][]float32, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(data) < 16 || !bytes.HasPrefix(data, []byte("SWV1")) {
		return nil, fmt.Errorf("%s: not a vector file", path)
	}
	body, sum := data[:len(data)-4], binary.LittleEndian.Uint32(data[len(data)-4:])
	dim := int(binary.LittleEndian.Uint32(data[4:]))
	count := int(binary.LittleEndian.Uint32(data[8:]))
	if len(body) != 12+4*dim*count || crc32.ChecksumIEEE(body) != sum {
		return nil, fmt.Errorf("%s: damaged", path)
	}
	numbers := make([]float32, dim*count)
	for i := range numbers {
		numbers[i] = math.Float32frombits(binary.LittleEndian.Uint32(body[12+4*i:]))
	}
	vectors := make([][]float32, count)
	for i := range vectors {
		vectors[i] = numbers[i*dim : (i+1)*dim]
	}
	return vectors, nil
}
~~~

Create `coordinator/cmd/searchctl/main.go`:

<!-- file: coordinator/cmd/searchctl/main.go -->
~~~go
// Command searchctl loads a cluster and judges its answers.
package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"slices"
	"time"

	"switchyard/search/cluster"
	"switchyard/search/corpus"
	"switchyard/search/rank"
)

const usage = `usage:
  searchctl load DATA_DIR SHARDS         store the corpus
  searchctl compare DATA_DIR SHARDS SHARDS   ask two clusters the same questions
SHARDS is a list of addresses, in order: 127.0.0.1:7001,127.0.0.1:7002`

func main() {
	log.SetFlags(0)
	ctx := context.Background()
	args := os.Args[1:]
	var err error
	switch {
	case len(args) == 3 && args[0] == "load":
		err = load(ctx, args[1], cluster.Connect(args[2]))
	case len(args) == 4 && args[0] == "compare":
		err = compare(ctx, args[1], cluster.Connect(args[2]), cluster.Connect(args[3]))
	default:
		log.Fatal(usage)
	}
	if err != nil {
		log.Fatal(err)
	}
}

func load(ctx context.Context, dir string, c *cluster.Cluster) error {
	posts, vectors, err := corpus.Read[corpus.Post](dir, "docs")
	if err != nil {
		return err
	}
	changes := make([]cluster.Change, len(posts))
	for i, post := range posts {
		changes[i].Put = &cluster.Post{
			ID: post.ID, Tenant: post.Forum, Title: post.Title, Body: post.Text, Vector: vectors[i],
		}
	}
	start := time.Now()
	for some := range slices.Chunk(changes, 1000) {
		if err := c.Write(ctx, some); err != nil {
			return err
		}
	}
	fmt.Printf("%d posts in %.1f s\n", len(posts), time.Since(start).Seconds())
	return nil
}

func compare(ctx context.Context, dir string, clusters ...*cluster.Cluster) error {
	questions, vectors, err := corpus.Read[corpus.Question](dir, "queries")
	if err != nil {
		return err
	}
	quality := make([][]float64, len(clusters))
	answers := make([][][]rank.Post, len(clusters))
	fmt.Println("      nDCG@10   p50 ms   p99 ms")
	for i, c := range clusters {
		var times []float64
		for q, question := range questions {
			start := time.Now()
			found, err := c.Search(ctx, cluster.Question{
				Tenant: question.Forum, Text: question.Text, Vector: vectors[q],
			}, 10)
			if err != nil {
				return err
			}
			times = append(times, time.Since(start).Seconds()*1000)
			answers[i] = append(answers[i], found)
			quality[i] = append(quality[i], rank.NDCG(found, question.Relevant))
		}
		slices.Sort(times)
		n := len(times)
		fmt.Printf("%s      %.4f   %6.2f   %6.2f\n", string(rune('A'+i)), rank.Mean(quality[i]), times[n/2], times[n*99/100])
	}
	same, shared := 0, 0
	for q := range questions {
		a, b := answers[0][q], answers[1][q]
		common := 0
		for _, post := range a {
			if slices.ContainsFunc(b, func(p rank.Post) bool { return p.ID == post.ID }) {
				common++
			}
		}
		shared += common
		if slices.EqualFunc(a, b, func(p, r rank.Post) bool { return p.ID == r.ID }) {
			same++
		}
	}
	mean, low, high := rank.Gain(quality[0], quality[1])
	n := float64(len(questions))
	fmt.Printf("B - A: %+.4f nDCG (%+.4f to %+.4f)\n", mean, low, high)
	fmt.Printf("same ten in the same order: %.0f%%, posts in common: %.1f of 10\n", 100*float64(same)/n, float64(shared)/n)
	return nil
}
~~~

~~~bash
go -C coordinator vet ./... && go -C coordinator test -race ./...
go -C coordinator build -o ../searchctl ./cmd/searchctl
~~~

<!-- run: test -z "$(gofmt -l coordinator)" && go -C coordinator vet ./... && go -C coordinator test -race ./... && go -C coordinator build -o ../searchctl ./cmd/searchctl -->

### Step 5: Start four shards, and one

Create `lab/cluster.py`:

<!-- file: lab/cluster.py -->
~~~python
"""Run a set of shards until Ctrl-C, or until it's told to stop with `kill`.

Usage: python3 lab/cluster.py STORES_DIR SHARDS [FIRST_PORT]
"""

import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

DIM = "384"


def vsd() -> str:
    paths = list(Path("shard/target").glob("release/vsd"))
    if not paths:
        raise SystemExit("build it first: cargo build --release --manifest-path shard/Cargo.toml")
    return str(paths[0])


def start(store: Path, port: int) -> subprocess.Popen:
    return subprocess.Popen([vsd(), str(store), DIM, f"127.0.0.1:{port}"])


def wait_until_up(port: int, process: subprocess.Popen, seconds: float = 60) -> None:
    """A shard answers once it has read its store back."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise SystemExit(f"the shard on port {port} stopped: status {process.returncode}")
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1).close()
            return
        except OSError:
            time.sleep(0.1)
    raise SystemExit(f"the shard on port {port} isn't answering")


def main() -> None:
    stores, count = Path(sys.argv[1]), int(sys.argv[2])
    first = int(sys.argv[3]) if len(sys.argv) > 3 else 7001
    stores.mkdir(parents=True, exist_ok=True)
    # By default `kill` would end this program and leave the shards running.
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    ports = range(first, first + count)
    shards = [start(stores / f"shard{i}", port) for i, port in enumerate(ports)]
    try:
        for port, shard in zip(ports, shards, strict=True):
            wait_until_up(port, shard)
        print("ready:", ",".join(f"127.0.0.1:{port}" for port in ports), flush=True)
        shards[0].wait()
    except KeyboardInterrupt:
        pass
    finally:
        for shard in shards:
            shard.terminate()
        for shard in shards:
            shard.wait()


if __name__ == "__main__":
    main()
~~~

<!-- run: python3 -m py_compile lab/cluster.py lab/question.py && rm -r lab/__pycache__ -->

In one terminal, start four shards. In a second, start a cluster of **one** shard, which will hold everything and be the judge:

~~~bash
python3 lab/cluster.py stores/four 4 7001      # first terminal
python3 lab/cluster.py stores/all 1 7101       # second terminal
~~~

In a third, load both:

~~~bash
FOUR=127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003,127.0.0.1:7004
ALL=127.0.0.1:7101
./searchctl load data $FOUR
./searchctl load data $ALL
curl -s localhost:7001/health
~~~

~~~text
119961 posts in 21.2 s
119961 posts in 34.8 s
{"searching":0,"segments":[10000,10000,9991]}
~~~

Four shards load faster because each builds its own graph at the same time. The posts are spread almost perfectly.

### Step 6: Is it the same search?

Before you compare them, consider what differs. Each shard works out how rare a word is from *its own* posts, a quarter of the total. So the same word gets a slightly different score on each shard. The usual fix is an extra round trip: first ask every shard for its counts, add them up, then send the totals along with the question. Elasticsearch offers this as an option.

Predict: how much worse are four shards that don't do it?

~~~bash
./searchctl compare data $ALL $FOUR
~~~

~~~text
      nDCG@10   p50 ms   p99 ms
A      0.3345     2.09     5.54
B      0.3353     2.36     4.71
B - A: +0.0009 nDCG (-0.0011 to +0.0031)
same ten in the same order: 19%, posts in common: 9.5 of 10
~~~

- **Quality is the same.** The difference is +0.0009, with a range that runs from a little worse to a little better.
- **The answers aren't.** Only 19% of the questions get the same ten posts in the same order, though 9.5 of 10 are in common. Neighbours swap places when their scores are nearly equal.
- **So is the speed.** Four shards do less work each, and the coordinator waits for the slowest. Here those cancel out.

With posts spread by hash, each shard is a fair sample of the whole, so its counts are close to right. An extra round trip on every search would buy nothing you can measure. **Measure before you build the clever fix.** If you had split by tenant or by topic, the samples wouldn't be fair, and the answer might be different.

### Step 7: Break it: fuse on each shard

It would be tidier for a shard to return ten finished results, and it would send far less data. In `Search`, replace everything after the error check with this:

~~~go
	var lists [][]rank.Post
	for _, f := range found {
		lists = append(lists, rank.Fuse(n, f.Meaning, f.Words))
	}
	return rank.Merge(lists, n), nil
~~~

The test from Step 1 fails: `got [4 1 2], want 1 and 2, then 4`. Suppose nobody had written it. Build `searchctl` again and compare:

~~~text
      nDCG@10   p50 ms   p99 ms
A      0.3345     2.05     5.66
B      0.3174     2.37     4.59
B - A: -0.0170 nDCG (-0.0215 to -0.0124)
same ten in the same order: 0%, posts in common: 8.3 of 10
~~~

Every search still returns ten sensible-looking posts, just as fast. Quality fell by 0.017, and the whole range is below zero. In AI 06, fusing gained 0.014 on this measure, and you weren't sure even that was real. **This mistake costs more than fusion was worth, and nothing but a judged comparison shows it.** In the private runs behind this lesson, it grew worse with more shards: at 16, the loss was 0.047.

Put the code back, build again, and stop both clusters with Ctrl-C.

## Check it

~~~bash
go -C coordinator test -race ./...
./searchctl compare data $ALL $FOUR
~~~

The tests pass, and the range of the difference includes zero.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `shard 2: 503: too busy` | Something else is searching at the same time, or an earlier run is still going |
| `address already in use` | Shards from an earlier run. `pkill -x vsd`, then start again |
| `compare` shows B much worse | The lists are fused before they're merged, or the two clusters don't hold the same posts |
| Some posts are missing | You loaded with the shards in a different order. An address's place in the list *is* its shard number |
| The first cluster is slow for a minute | It's merging segments. `curl localhost:7101/health` shows how many are left |

Next: [Put the model in front](03-put-the-model-in-front.md).
