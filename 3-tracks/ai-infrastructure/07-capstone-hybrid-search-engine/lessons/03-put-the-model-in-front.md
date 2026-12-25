# 03 Put the model in front

> Hybrid search engine capstone · Week 1 · Time: ~6 h · Builds on: 02, AI 06 lessons 01 and 07

## The problem

The shards want vectors, and people type words. So every search first needs the embedding model, which is slower than the whole search behind it and runs on a server of its own.

You've just made one more machine that can take the search down. If the model's server freezes, four healthy shards sit idle, though half of what they do, searching by words, doesn't need a vector.

## The mental model

~~~text
                   ┌────────────── the whole search: at most 1 s ───────────────┐
 words ─▶ searchd ─┤                                                            ├─▶ posts + "missing"
                   │ remembered? ──yes──────────────┐                           │
                   │     │ no                       ▼                           │
                   │ breaker open? ──yes──▶ no vector ──▶ words only            │
                   │     │ no                       ▲                           │
                   │ ask the model, ≤ 150 ms ──late─┘                           │
                   │     └──────vector──▶ scatter, merge, fuse                  │
                   └────────────────────────────────────────────────────────────┘
~~~

| Term | Meaning here |
|---|---|
| **Optional dependency** | Something a search is better with, but can do without |
| **Time limit of its own** | The model may use part of the search's time, never all of it |
| **Circuit breaker** | After a few failures in a row, stop asking, and let one request a second go and look |
| **Degraded answer** | A worse answer that says it's worse |

## The pattern

**An optional dependency needs three things: a time limit of its own, a way to stop asking, and a field that says it was missing.** Without the first, it isn't optional. Without the second, every request pays the limit for nothing. Without the third, nobody finds out.

## Build it

### Step 1: Decide what a client sees

Write down what you'd return in each case before you read on.

| | Search | Write |
|---|---|---|
| The model is down | ? | ? |
| A shard is down | ? | ? |
| The question is empty | ? | ? |

<details>
<summary>What this lesson does</summary>

| | Search | Write |
|---|---|---|
| The model is down | 200, words only, `"missing":["meaning"]` | 503: nothing is stored |
| A shard is down | 503 for now, lesson 05 does better | 503: some of it may be stored, send it again |
| The question is empty | 400: sending it again won't help | 400 |

A search can do without the vector. A write can't, because the post would stay hard to find long after the model came back, with nothing to show it.

</details>

### Step 2: The breaker

Create `coordinator/breaker/breaker.go`:

<!-- file: coordinator/breaker/breaker.go -->
~~~go
// Package breaker stops asking a server that keeps failing.
package breaker

import (
	"sync"
	"time"
)

const (
	failures = 3 // in a row, before it opens
	rest     = time.Second
)

// Breaker is closed at first: every request goes through. After a few failures in a
// row it opens, and lets one request a second through to see if things are better.
type Breaker struct {
	mu     sync.Mutex
	failed int
	next   time.Time
}

// Allow says whether to send a request now. Report what became of it.
func (b *Breaker) Allow() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.failed < failures {
		return true
	}
	now := time.Now()
	if now.Before(b.next) {
		return false
	}
	b.next = now.Add(rest)
	return true
}

func (b *Breaker) Report(ok bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if ok {
		b.failed = 0
		return
	}
	b.failed++
	if b.failed == failures {
		b.next = time.Now().Add(rest)
	}
}
~~~

Create `coordinator/breaker/breaker_test.go`:

<!-- file: coordinator/breaker/breaker_test.go -->
~~~go
package breaker

import (
	"testing"
	"testing/synctest"
	"time"
)

func TestItOpensAfterFailuresInARowAndTriesOnceASecond(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var b Breaker
		allowed := func(want bool) {
			t.Helper()
			if got := b.Allow(); got != want {
				t.Fatalf("allowed: %v, want %v", got, want)
			}
		}
		b.Report(false)
		b.Report(false)
		b.Report(true) // not in a row
		b.Report(false)
		b.Report(false)
		allowed(true)
		b.Report(false)
		allowed(false)

		time.Sleep(rest)
		allowed(true)  // one goes to look
		allowed(false) // the others don't wait for it
		b.Report(false)
		allowed(false)

		time.Sleep(rest)
		allowed(true)
		b.Report(true)
		allowed(true)
		allowed(true)
	})
}
~~~

`synctest` runs the test on a fake clock that jumps ahead whenever everybody is asleep. The test sleeps for two seconds and takes none.

### Step 3: Ask the model

Create `coordinator/embed/cache.go`. It's the usual pair: a map to find an entry, and a list to know which one is oldest.

<!-- file: coordinator/embed/cache.go -->
~~~go
package embed

import (
	"container/list"
	"sync"
)

// cache remembers the vectors of the questions asked most recently.
type cache struct {
	mu     sync.Mutex
	size   int
	places map[string]*list.Element
	recent *list.List // the latest first
}

type entry struct {
	text   string
	vector []float32
}

func newCache(size int) *cache {
	return &cache{size: size, places: make(map[string]*list.Element), recent: list.New()}
}

func (c *cache) get(text string) ([]float32, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	place, ok := c.places[text]
	if !ok {
		return nil, false
	}
	c.recent.MoveToFront(place)
	return place.Value.(entry).vector, true
}

func (c *cache) put(text string, vector []float32) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.places[text]; ok {
		return // another request for the same text got here first
	}
	c.places[text] = c.recent.PushFront(entry{text, vector})
	if c.recent.Len() > c.size {
		delete(c.places, c.recent.Remove(c.recent.Back()).(entry).text)
	}
}
~~~

Create `coordinator/embed/embed.go`:

<!-- file: coordinator/embed/embed.go -->
~~~go
// Package embed turns text into vectors, with a server that may be slow or gone.
package embed

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"time"

	"switchyard/search/breaker"
)

// The corpus was embedded with titles cut to this many characters.
const longest = 400

// ErrResting means the server has been failing, and wasn't asked.
var ErrResting = errors.New("the embedding server is failing")

type Server struct {
	url     string
	dim     int
	limit   time.Duration
	http    *http.Client
	breaker breaker.Breaker
	cache   *cache
}

// New uses the server at url. A question may take up to limit, and the last `keep`
// questions' vectors are remembered.
func New(url string, dim int, limit time.Duration, keep int) *Server {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = 64
	return &Server{
		url: url, dim: dim, limit: limit, cache: newCache(keep),
		http: &http.Client{Transport: transport},
	}
}

// Question embeds what somebody is searching for. It gives up early: there's another
// way to search, and it needs some of the time.
func (s *Server) Question(ctx context.Context, text string) ([]float32, error) {
	if vector, ok := s.cache.get(text); ok {
		return vector, nil
	}
	if !s.breaker.Allow() {
		return nil, ErrResting
	}
	limited, cancel := context.WithTimeout(ctx, s.limit)
	defer cancel()
	vectors, err := s.ask(limited, []string{text})
	if ctx.Err() == nil { // if the caller left, that says nothing about the server
		s.breaker.Report(err == nil)
	}
	if err != nil {
		return nil, err
	}
	s.cache.put(text, vectors[0])
	return vectors[0], nil
}

// Titles embeds the titles of posts that are being stored. There's no other way to
// do that, so it waits as long as ctx allows.
func (s *Server) Titles(ctx context.Context, titles []string) ([][]float32, error) {
	if len(titles) == 0 {
		return nil, nil
	}
	return s.ask(ctx, titles)
}

func (s *Server) ask(ctx context.Context, texts []string) ([][]float32, error) {
	input := make([]string, len(texts))
	for i, text := range texts {
		input[i] = cut(text)
	}
	body, err := json.Marshal(map[string]any{"input": input})
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, s.url+"/v1/embeddings", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := s.http.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	answer, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("embedding server: %d: %.200s", response.StatusCode, answer)
	}
	var reply struct {
		Data []struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		} `json:"data"`
	}
	if err := json.Unmarshal(answer, &reply); err != nil {
		return nil, err
	}
	vectors := make([][]float32, len(texts))
	for _, d := range reply.Data {
		if d.Index < 0 || d.Index >= len(texts) || vectors[d.Index] != nil {
			return nil, fmt.Errorf("embedding server: unexpected index %d", d.Index)
		}
		if vectors[d.Index], err = s.unit(d.Embedding); err != nil {
			return nil, err
		}
	}
	if len(reply.Data) != len(texts) {
		return nil, fmt.Errorf("embedding server: %d vectors for %d texts", len(reply.Data), len(texts))
	}
	return vectors, nil
}

// cut shortens a text exactly as corpus/embed.py did. A question has to be treated
// the same way as the titles it's compared with.
func cut(text string) string {
	if characters := []rune(text); len(characters) > longest {
		return string(characters[:longest])
	}
	return text
}

// unit scales a vector to length 1, which is what the shards accept.
func (s *Server) unit(vector []float32) ([]float32, error) {
	if len(vector) != s.dim {
		return nil, fmt.Errorf("embedding server: %d numbers, want %d", len(vector), s.dim)
	}
	var sum float64
	for _, x := range vector {
		sum += float64(x) * float64(x)
	}
	length := math.Sqrt(sum)
	if length == 0 || math.IsNaN(length) || math.IsInf(length, 0) {
		return nil, errors.New("embedding server: a vector with no direction")
	}
	for i, x := range vector {
		vector[i] = float32(float64(x) / length)
	}
	return vector, nil
}
~~~

- **`cut` and `unit` repeat what `corpus/embed.py` did.** A question treated differently from the titles still gets a vector, and the search still returns posts. They're just worse, and no error tells you.
- **A caller who leaves isn't counted.** Otherwise three impatient people could switch the model off for everybody.
- **The model's answer isn't trusted.** Its length, its order and its numbers are checked here, where the error can still name the server at fault.

Create `coordinator/embed/embed_test.go`:

<!-- file: coordinator/embed/embed_test.go -->
~~~go
package embed

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// fake is an embedding server. Each text's vector is its length and 1, not scaled.
type fake struct {
	*httptest.Server
	asked atomic.Int32
	hang  atomic.Bool
}

func start(t *testing.T) *fake {
	f := &fake{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.asked.Add(1)
		var body struct{ Input []string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if f.hang.Load() {
			<-r.Context().Done()
			return
		}
		var data []map[string]any
		for i, text := range body.Input { // in the wrong order, which is allowed
			data = append([]map[string]any{{"index": i, "embedding": []int{len(text), 1}}}, data...)
		}
		json.NewEncoder(w).Encode(map[string]any{"data": data})
	}))
	t.Cleanup(f.Close)
	return f
}

func TestVectorsComeBackInOrderCutAndScaled(t *testing.T) {
	server := New(start(t).URL, 2, time.Second, 10)
	vectors, err := server.Titles(t.Context(), []string{"abc", strings.Repeat("x", 1000)})
	if err != nil {
		t.Fatal(err)
	}
	for i, length := range []float32{3, 400} {
		v := vectors[i]
		if size := v[0]*v[0] + v[1]*v[1]; size < 0.9999 || size > 1.0001 {
			t.Errorf("vector %d has length² %v", i, size)
		}
		if ratio := v[0] / v[1]; ratio < length*0.999 || ratio > length*1.001 {
			t.Errorf("text %d was embedded with %v characters, want %v", i, ratio, length)
		}
	}
	if _, err := New(start(t).URL, 3, time.Second, 10).Titles(t.Context(), []string{"abc"}); err == nil {
		t.Error("a vector of the wrong length was accepted")
	}
}

func TestQuestionsAreRememberedAndTheOldestForgotten(t *testing.T) {
	f := start(t)
	server := New(f.URL, 2, time.Second, 2)
	for _, text := range []string{"a", "b", "a", "c", "a", "b"} { // c pushes b out
		if _, err := server.Question(t.Context(), text); err != nil {
			t.Fatal(err)
		}
	}
	if got := f.asked.Load(); got != 4 {
		t.Errorf("asked %d times, want 4: a, b, c, b", got)
	}
}

func TestAServerThatHangsIsSoonLeftAlone(t *testing.T) {
	f := start(t)
	server := New(f.URL, 2, 200*time.Millisecond, 10)
	if _, err := server.Question(t.Context(), "known"); err != nil {
		t.Fatal(err)
	}
	f.hang.Store(true)
	// Callers who leave say nothing about the server.
	for range 5 {
		gone, cancel := context.WithTimeout(t.Context(), time.Millisecond)
		server.Question(gone, "new")
		cancel()
	}
	patient, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	for range 3 {
		if _, err := server.Question(patient, "new"); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("got %v, want a deadline", err)
		}
	}
	if patient.Err() != nil {
		t.Fatal("it used up all of the caller's time")
	}
	begin := time.Now()
	for range 100 {
		if _, err := server.Question(t.Context(), "new"); !errors.Is(err, ErrResting) {
			t.Fatalf("got %v, want ErrResting", err)
		}
	}
	if took := time.Since(begin); took > 150*time.Millisecond {
		t.Errorf("100 questions waited %v", took)
	}
	if _, err := server.Question(t.Context(), "known"); err != nil {
		t.Errorf("a remembered question needs no server: %v", err)
	}
}
~~~

### Step 4: The public API

Create `coordinator/api/api.go`:

<!-- file: coordinator/api/api.go -->
~~~go
// Package api is what clients see: search and write, in words.
package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"switchyard/search/cluster"
	"switchyard/search/embed"
	"switchyard/search/rank"
)

const (
	searchLimit = time.Second
	writeLimit  = 10 * time.Second
	longest     = 1000 // characters in a question
	most        = 50   // results of a search, and changes in a write
)

type Question struct {
	Tenant string `json:"tenant"`
	Text   string `json:"text"`
	N      int    `json:"n"` // 10 if left out
}

type Answer struct {
	Posts []rank.Post `json:"posts"`
	// Missing lists what the answer had to do without. It's never left out: an
	// empty list is a promise that this is the best answer there is.
	Missing []string `json:"missing"`
}

// Change is one write: a post to put, or the ID of one to delete.
type Change struct {
	Put    *Post   `json:"put,omitempty"`
	Delete *uint32 `json:"delete,omitempty"`
}

type Post struct {
	ID     uint32 `json:"id"`
	Tenant string `json:"tenant"`
	Title  string `json:"title"`
	Body   string `json:"body"`
}

type service struct {
	cluster *cluster.Cluster
	embed   *embed.Server
}

func Handler(c *cluster.Cluster, e *embed.Server) http.Handler {
	s := &service{c, e}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /search", s.search)
	mux.HandleFunc("POST /write", s.write)
	return mux
}

func (s *service) search(w http.ResponseWriter, r *http.Request) {
	question := Question{N: 10}
	if !read(w, r, &question) {
		return
	}
	switch {
	case question.Tenant == "":
		http.Error(w, "whose posts? tenant is empty", http.StatusBadRequest)
		return
	case question.Text == "" || len([]rune(question.Text)) > longest:
		http.Error(w, fmt.Sprintf("text must have 1 to %d characters", longest), http.StatusBadRequest)
		return
	case question.N < 1 || question.N > most:
		http.Error(w, fmt.Sprintf("n must be 1 to %d", most), http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), searchLimit)
	defer cancel()

	answer := Answer{Posts: []rank.Post{}, Missing: []string{}} // never null
	vector, err := s.embed.Question(ctx, question.Text)
	if err != nil {
		// Words still work. A worse answer beats none, if we say that it's worse.
		answer.Missing = append(answer.Missing, "meaning")
		if !errors.Is(err, embed.ErrResting) {
			slog.Warn("searching by words only", "error", err)
		}
	}
	posts, err := s.cluster.Search(ctx, cluster.Question{
		Tenant: question.Tenant, Text: question.Text, Vector: vector,
	}, question.N)
	if err != nil {
		unavailable(w, "search", err)
		return
	}
	answer.Posts = append(answer.Posts, posts...)
	reply(w, answer)
}

// write stores a list of changes. Everything is stored when it answers 200. After
// anything else some of it may be, and the client sends the same list again: putting
// a post twice, or deleting it twice, ends the same as once.
func (s *service) write(w http.ResponseWriter, r *http.Request) {
	var changes []Change
	if !read(w, r, &changes) {
		return
	}
	if len(changes) == 0 || len(changes) > most {
		http.Error(w, fmt.Sprintf("send 1 to %d changes", most), http.StatusBadRequest)
		return
	}
	var titles []string
	for i, change := range changes {
		if (change.Put == nil) == (change.Delete == nil) {
			http.Error(w, fmt.Sprintf("change %d: want either put or delete", i), http.StatusBadRequest)
			return
		}
		if post := change.Put; post != nil {
			if post.Tenant == "" || post.Title == "" {
				http.Error(w, fmt.Sprintf("change %d: tenant and title can't be empty", i), http.StatusBadRequest)
				return
			}
			titles = append(titles, post.Title)
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), writeLimit)
	defer cancel()
	// Unlike a search, a write can't do without: the post would be stored half-found.
	vectors, err := s.embed.Titles(ctx, titles)
	if err != nil {
		unavailable(w, "embed", err)
		return
	}
	ready := make([]cluster.Change, len(changes))
	for i, change := range changes {
		if ready[i].Delete = change.Delete; change.Put != nil {
			post := change.Put
			ready[i].Put = &cluster.Post{
				ID: post.ID, Tenant: post.Tenant, Title: post.Title, Body: post.Body, Vector: vectors[0],
			}
			vectors = vectors[1:]
		}
	}
	if err := s.cluster.Write(ctx, ready); err != nil {
		unavailable(w, "write", err)
		return
	}
	reply(w, map[string]int{"written": len(changes)})
}

func read(w http.ResponseWriter, r *http.Request, into any) bool {
	body := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20))
	body.DisallowUnknownFields()
	if err := body.Decode(into); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return false
	}
	return true
}

func reply(w http.ResponseWriter, answer any) {
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(answer); err != nil {
		slog.Warn("the client left", "error", err)
	}
}

// unavailable tells the client to try again, and only the log which machine it was.
func unavailable(w http.ResponseWriter, what string, err error) {
	slog.Error(what, "error", err)
	http.Error(w, what+" isn't possible right now", http.StatusServiceUnavailable)
}
~~~

- **`missing` is always there, even when it's empty.** A field that only appears when something is wrong is a field nobody knows to look for.
- **A write can be sent again safely.** Putting the same post twice stores it once, because its id is the client's. So after any 503 the client repeats the whole list, and needn't know which part worked.
- **The client isn't told which machine failed.** The log is.

What this API doesn't do: it believes the `tenant` in the request. A real one would take it from the caller's token, and check that a post's id belongs to that tenant before replacing it. That's why `searchd` listens on loopback only.

Create `coordinator/api/api_test.go`:

<!-- file: coordinator/api/api_test.go -->
~~~go
package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"switchyard/search/cluster"
	"switchyard/search/embed"
)

// system is a coordinator with one shard and an embedding server, both fake. The
// shard keeps the last body it was sent.
type system struct {
	handler   http.Handler
	sent      string
	shardDown atomic.Bool
	embedDown atomic.Bool
}

func start(t *testing.T) *system {
	s := &system{}
	shard := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.shardDown.Load() {
			http.Error(w, "10.0.0.7 is on fire", http.StatusInternalServerError)
			return
		}
		body, _ := io.ReadAll(r.Body)
		s.sent = string(body)
		if strings.Contains(s.sent, "nobody") {
			io.WriteString(w, `{"meaning":[],"words":[]}`)
			return
		}
		io.WriteString(w, `{"meaning":[],"words":[{"id":7,"title":"disk full","score":2}]}`)
	}))
	t.Cleanup(shard.Close)
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Input []string }
		json.NewDecoder(r.Body).Decode(&body)
		if s.embedDown.Load() {
			<-r.Context().Done()
			return
		}
		var data []map[string]any
		for i, text := range body.Input {
			data = append(data, map[string]any{"index": i, "embedding": []int{len(text), 0}})
		}
		json.NewEncoder(w).Encode(map[string]any{"data": data})
	}))
	t.Cleanup(model.Close)
	c := cluster.New([]string{shard.URL})
	s.handler = Handler(c, embed.New(model.URL, 2, 200*time.Millisecond, 10))
	return s
}

func (s *system) call(path, body string) (int, string) {
	recorder := httptest.NewRecorder()
	s.handler.ServeHTTP(recorder, httptest.NewRequest("POST", path, strings.NewReader(body)))
	return recorder.Code, strings.TrimSpace(recorder.Body.String())
}

func TestAnAnswerSaysWhatItDidWithout(t *testing.T) {
	s := start(t)
	question := `{"tenant":"ada","text":"disk"}`
	status, body := s.call("/search", question)
	if status != 200 || !strings.HasSuffix(body, `"missing":[]}`) {
		t.Fatalf("%d %s", status, body)
	}
	if !strings.Contains(s.sent, `"vector":[1,0]`) {
		t.Fatalf("the shard was sent %s", s.sent)
	}
	if _, body := s.call("/search", `{"tenant":"nobody","text":"disk"}`); body != `{"posts":[],"missing":[]}` {
		t.Fatalf("nothing was found, and the client was sent %s", body)
	}
	s.embedDown.Store(true)
	status, body = s.call("/search", `{"tenant":"ada","text":"disks"}`)
	if status != 200 || !strings.Contains(body, `"id":7`) || !strings.HasSuffix(body, `"missing":["meaning"]}`) {
		t.Fatalf("%d %s", status, body)
	}
	if !strings.Contains(s.sent, `"vector":null`) {
		t.Fatalf("the shard was sent %s", s.sent)
	}
}

func TestAWriteIsStoredWholeOrNotConfirmed(t *testing.T) {
	s := start(t)
	changes := `[{"delete":3},{"put":{"id":7,"tenant":"ada","title":"disk full","body":""}}]`
	if status, body := s.call("/write", changes); status != 200 || body != `{"written":2}` {
		t.Fatalf("%d %s", status, body)
	}
	if want := `"title":"disk full","body":"","vector":[1,0]`; !strings.Contains(s.sent, want) {
		t.Fatalf("the shard was sent %s", s.sent)
	}
	s.shardDown.Store(true)
	status, body := s.call("/write", changes)
	if status != 503 || strings.Contains(body, "10.0.0.7") {
		t.Fatalf("%d %s", status, body)
	}
}

func TestNonsenseIsRefused(t *testing.T) {
	s := start(t)
	for _, body := range []string{
		`{"text":"disk"}`, `{"tenant":"ada","text":""}`, `{"tenant":"ada","text":"disk","n":51}`,
		`{"tenant":"ada","text":"disk","limit":5}`, `{"tenant":"ada","text":"` + strings.Repeat("x", 1001) + `"}`,
	} {
		if status, answer := s.call("/search", body); status != 400 {
			t.Errorf("%.60s: %d %s", body, status, answer)
		}
	}
	for _, body := range []string{
		`[]`, `[{}]`, `[{"delete":1,"put":{"id":1,"tenant":"ada","title":"x","body":""}}]`,
		`[{"put":{"id":1,"tenant":"ada","title":"","body":"x"}}]`,
	} {
		if status, answer := s.call("/write", body); status != 400 {
			t.Errorf("%s: %d %s", body, status, answer)
		}
	}
	if s.sent != "" {
		t.Errorf("a shard was sent %s", s.sent)
	}
}
~~~

Create `coordinator/cmd/searchd/main.go`:

<!-- file: coordinator/cmd/searchd/main.go -->
~~~go
// Command searchd answers searches: the one address clients need to know.
package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os/signal"
	"syscall"
	"time"

	"switchyard/search/api"
	"switchyard/search/cluster"
	"switchyard/search/embed"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:7000", "address to serve")
	shards := flag.String("shards", "", "the shards' addresses, in order: 127.0.0.1:7001,127.0.0.1:7002")
	model := flag.String("embed", "http://127.0.0.1:8098", "the embedding server")
	dim := flag.Int("dim", 384, "numbers in a vector")
	limit := flag.Duration("embed-limit", 150*time.Millisecond, "the longest a question waits for its vector")
	keep := flag.Int("cache", 10_000, "questions whose vectors are remembered")
	flag.Parse()
	host, _, err := net.SplitHostPort(*listen)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		log.Fatal("there's no authentication here: listen on loopback only")
	}
	if *shards == "" {
		log.Fatal("which shards?")
	}
	c := cluster.Connect(*shards)
	server := &http.Server{
		Addr:              *listen,
		Handler:           api.Handler(c, embed.New(*model, *dim, *limit, *keep)),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		IdleTimeout:       time.Minute,
	}
	stop, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	stopped := make(chan error, 1)
	go func() {
		<-stop.Done()
		// Every request in progress gets the time to finish.
		wait, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		stopped <- server.Shutdown(wait)
	}()
	slog.Info("listening", "address", *listen)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	if err := <-stopped; err != nil {
		log.Fatal(err)
	}
}
~~~

`searchctl` gets a third command that behaves like a client. It sends words, and counts what was missing:

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
import (
	"context"
	"fmt"
	"log"
	"os"
~~~

Replace it with:

~~~go
import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go

	"switchyard/search/cluster"
~~~

Replace it with:

~~~go

	"switchyard/search/api"
	"switchyard/search/cluster"
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
  searchctl compare DATA_DIR SHARDS SHARDS   ask two clusters the same questions
SHARDS is a list of addresses, in order: 127.0.0.1:7001,127.0.0.1:7002`
~~~

Replace it with:

~~~go
  searchctl compare DATA_DIR SHARDS SHARDS   ask two clusters the same questions
  searchctl judge DATA_DIR ADDRESS       ask a coordinator the questions, in words
SHARDS is a list of addresses, in order: 127.0.0.1:7001,127.0.0.1:7002`
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
		err = compare(ctx, args[1], cluster.Connect(args[2]), cluster.Connect(args[3]))
	default:
~~~

Replace it with:

~~~go
		err = compare(ctx, args[1], cluster.Connect(args[2]), cluster.Connect(args[3]))
	case len(args) == 3 && args[0] == "judge":
		err = judge(args[1], args[2])
	default:
~~~

<!-- edit: coordinator/cmd/searchctl/main.go -->
~~~go
	fmt.Printf("same ten in the same order: %.0f%%, posts in common: %.1f of 10\n", 100*float64(same)/n, float64(shared)/n)
	return nil
}
~~~

Replace it with:

~~~go
	fmt.Printf("same ten in the same order: %.0f%%, posts in common: %.1f of 10\n", 100*float64(same)/n, float64(shared)/n)
	return nil
}

// judge does what a client does: it sends words, and reads what's missing.
func judge(dir, address string) error {
	questions, _, err := corpus.Read[corpus.Question](dir, "queries")
	if err != nil {
		return err
	}
	var times, quality []float64
	missing := make(map[string]int)
	failed := 0
	for _, question := range questions {
		start := time.Now()
		answer, err := ask(address, api.Question{Tenant: question.Forum, Text: question.Text, N: 10})
		times = append(times, time.Since(start).Seconds()*1000)
		if err != nil {
			failed++
		}
		quality = append(quality, rank.NDCG(answer.Posts, question.Relevant))
		for _, what := range answer.Missing {
			missing[what]++
		}
	}
	slices.Sort(times)
	n := len(times)
	fmt.Println("nDCG@10   p50 ms   p99 ms   failed   missing")
	fmt.Printf("%.4f   %6.2f   %6.2f   %6d   %v\n", rank.Mean(quality), times[n/2], times[n*99/100], failed, missing)
	return nil
}

func ask(address string, question api.Question) (answer api.Answer, err error) {
	body, err := json.Marshal(question)
	if err != nil {
		return answer, err
	}
	response, err := http.Post("http://"+address+"/search", "application/json", bytes.NewReader(body))
	if err != nil {
		return answer, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		_, err := io.Copy(io.Discard, response.Body)
		return answer, errors.Join(err, errors.New(response.Status))
	}
	err = json.NewDecoder(response.Body).Decode(&answer)
	return answer, err
}
~~~

~~~bash
go -C coordinator vet ./... && go -C coordinator test -race ./...
go -C coordinator build -o ../searchctl ./cmd/searchctl
go -C coordinator build -o ../searchd ./cmd/searchd
~~~

<!-- run: test -z "$(gofmt -l coordinator)" && go -C coordinator vet ./... && go -C coordinator test -race ./... && go -C coordinator build -o ../searchctl ./cmd/searchctl && go -C coordinator build -o ../searchd ./cmd/searchd -->

### Step 5: Search in words

Start the embedding server with the command from [AI 06 lesson 01](../../06-vector-and-hybrid-search/lessons/01-fetch-and-embed-a-real-corpus.md), Step 8, and your four shards. Then:

~~~bash
./searchd -shards $FOUR      # in a terminal of its own, with FOUR set there too
curl -s localhost:7000/search -d '{"tenant":"unix","text":"how do i find out what is eating my disk","n":3}'
~~~

~~~text
{"posts":[{"id":18129,"title":"What's eating my disk space?","score":0.029906955},
          {"id":22645,"title":"How can I monitor disk io?","score":0.028949544},
          {"id":32088,"title":"How to find out Hard disk first \u0026 last sector ID's?","score":0.028083269}],"missing":[]}
~~~

Judge it twice in a row:

~~~bash
./searchctl judge data 127.0.0.1:7000
./searchctl judge data 127.0.0.1:7000
~~~

~~~text
nDCG@10   p50 ms   p99 ms   failed   missing
0.3350    10.42    14.99        0   map[]
0.3350     3.06     5.40        0   map[]
~~~

The quality is what lesson 02 got from the prepared vectors (0.3353), so the coordinator treats questions as the corpus was treated. The first run embedded every question, and the second remembered them all. **The model takes about 7 of the 10 ms**, more than twice as long as four searches, a merge and a fusion.

Don't promise anyone 3 ms, though. This list never repeats a question within a run. How much a cache helps depends on how often real people ask the same thing, and you can't know that without their log.

### Step 6: Write a post, twice

~~~bash
POST='[{"put":{"id":900001,"tenant":"unix","title":"Something is eating my disk","body":"It was journald. Cap it with SystemMaxUse."}}]'
curl -s localhost:7000/write -d "$POST"
curl -s localhost:7000/write -d "$POST"
curl -s localhost:7000/search -d '{"tenant":"unix","text":"what is eating my disk","n":2}'
curl -s localhost:7000/write -d '[{"delete":900001}]'
~~~

~~~text
{"written":1}
{"written":1}
{"posts":[{"id":900001,"title":"Something is eating my disk","score":0.032786883},
          {"id":18129,"title":"What's eating my disk space?","score":0.029116046}],"missing":[]}
{"written":1}
~~~

It's found at once, first in both lists (2/61 = 0.0328), and stored only once.

### Step 7: Freeze the model

A dead server refuses connections, which is quick. A frozen one accepts them and says nothing, which is worse. Restart `searchd`, so that it remembers nothing, and freeze the server:

~~~bash
docker pause vsearch-embed
for i in 1 2 3 4 5; do
  curl -s localhost:7000/search -d '{"tenant":"unix","text":"what is eating my disk","n":1}' -w ' %{time_total} s\n'
done
~~~

~~~text
{"posts":[{"id":19954,"title":"Show human readable file size in du","score":0.016393442}],"missing":["meaning"]}
 0.155393 s
 0.154083 s
 0.153008 s
 0.003499 s
 0.001719 s
~~~

(The answer was the same each time, and is shown once.) Three searches waited out the 150 ms, then the breaker opened. Judge it in this state:

~~~text
nDCG@10   p50 ms   p99 ms   failed   missing
0.3171     1.50     2.74        0   map[meaning:3153]
~~~

Nothing failed, and every answer says what it lacked. Quality fell by 0.018. Compare that with lesson 02's bug, which cost 0.017: **fusing on each shard was as bad as losing the model altogether, and it didn't say a word.**

An average hides the individual, too. "What's eating my disk space?" is gone from this answer, and the person who asked got something about `du`.

### Step 8: Break it: let the model use all the time

With the model still frozen, change `Question` in `embed.go` so the limit is gone:

~~~go
	limited, cancel := context.WithCancel(ctx)
~~~

The test says `it used up all of the caller's time`. Build `searchd`, start it, and run the loop from Step 7 again:

~~~text
search isn't possible right now
 1.002382 s
search isn't possible right now
 1.001660 s
~~~

It never gets better. Look at the log:

~~~text
WARN searching by words only error="Post \"http://127.0.0.1:8098/v1/embeddings\": context deadline exceeded"
ERROR search error="shard 3: Post \"http://127.0.0.1:7004/search\": context deadline exceeded"
~~~

The fallback ran, as designed, with no time left to do it in. The log blames shard 3, which is perfectly healthy. And because the caller's time was up as well, each failure looked like a caller who had left, so the breaker never opened. **One missing limit switched off the fallback, the breaker and the truth in the log.**

Put it back, build again, and `docker unpause vsearch-embed`. Within a second or so, `missing` is empty again.

## Check it

~~~bash
go -C coordinator test -race ./...
./searchctl judge data 127.0.0.1:7000
~~~

nDCG is about 0.335, nothing failed, and `missing` is `map[]`.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| Every answer is missing `meaning` | The embedding server isn't on port 8098. `searchd`'s log has the reason |
| A few answers are missing `meaning` | The model is slower on your machine. Look at the p99, then raise `-embed-limit` |
| Quality is well below 0.335 and nothing is missing | A different model, or `--pooling cls` was left out of the server's command |
| `512 numbers, want 384` or similar | That's another model |
| A test with a fake server hangs | The handler waits for the client to leave before it has read the body. Go only notices then |

Next: [Copy a shard](04-copy-a-shard.md).
