# Review lab: a file from an address

> Module: Finding bugs · Time: ~5 h · Builds on: lessons 05, 06 and 07 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

Your desk is safe now, and everybody knows it. So a teammate has built the next feature on top of it, and has taken care to use what you've made: `os.Root` for the files, the desk's own client for the call, a limit for the size. The description says so, the code is tidy, and the tests pass.

This is how holes come back. Nobody takes your repair out. They walk around it.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its test passes.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate on it. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first, if you haven't yet. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#41 Fetch a result from an address**
>
> Large customers have their files somewhere else, and don't want to upload them. With `POST /fetch?url=…&file=…`, the desk gets a file from an address and puts it with their results. Without `file`, it takes the name from the address.
>
> - **Safe calls:** it uses the desk's client, so the rules for addresses hold here, too.
> - **Safe files:** names are checked with `os.Root`. Nobody sees half of a file: it's written next to the results first, and then moved.
> - **At most 1 MB.**
> - **Quick:** a file is kept in memory for ten minutes. If somebody clicks ten times, we ask the other side once.
>
> **Testing:** `fetch_test.go` tests all four. `go test -race` is happy, and so is `check.sh`.

The diff, against the lab that lessons 00–07 leave you with. If you've done the module's gate already, then you've added a route, too. If the last part doesn't apply because of that, type its one line yourself.

<!-- file: pr-41.patch -->
~~~diff
diff --git a/desk/fetch.go b/desk/fetch.go
new file mode 100644
--- /dev/null
+++ b/desk/fetch.go
@@ -0,0 +1,108 @@
+package main
+
+import (
+	"errors"
+	"fmt"
+	"io"
+	"net/http"
+	"net/url"
+	"os"
+	"path"
+	"path/filepath"
+	"sync"
+	"time"
+)
+
+const (
+	fetchLimit = 1 << 20          // bytes
+	fetchKeep  = 10 * time.Minute // a file that was fetched is new enough for that long
+)
+
+type fetched struct {
+	data  []byte
+	until time.Time
+}
+
+var fetchCache = struct {
+	sync.Mutex
+	files map[string]fetched
+}{files: map[string]fetched{}}
+
+// fetch gets a file from an address, and keeps it with the customer's results.
+func (d *desk) fetch(w http.ResponseWriter, r *http.Request, who string) {
+	from, err := url.Parse(r.FormValue("url"))
+	if err != nil || from.Scheme != "http" && from.Scheme != "https" {
+		http.Error(w, "that's no address", http.StatusBadRequest)
+		return
+	}
+	name := r.FormValue("file")
+	if name == "" {
+		name = path.Base(from.Path)
+	}
+	data, err := d.download(from)
+	if err != nil {
+		http.Error(w, err.Error(), http.StatusBadGateway)
+		return
+	}
+	if err := d.keep(who, name, data); err != nil {
+		http.Error(w, "can't keep it", http.StatusBadRequest)
+		return
+	}
+	fmt.Fprintf(w, "%d bytes\n", len(data))
+}
+
+func (d *desk) download(from *url.URL) ([]byte, error) {
+	// Without what's after the "?": many people put the time there, and it's the same file.
+	key := from.Scheme + "://" + from.Host + from.Path
+	fetchCache.Lock()
+	known, ok := fetchCache.files[key]
+	fetchCache.Unlock()
+	if ok && time.Now().Before(known.until) {
+		return known.data, nil
+	}
+
+	// The desk's client, with its time limit. It keeps connections open, so that many small files are quick.
+	client := *d.client
+	client.Transport = &http.Transport{MaxIdleConnsPerHost: 16, IdleConnTimeout: time.Minute}
+	answer, err := client.Get(from.String())
+	if err != nil {
+		return nil, err
+	}
+	defer answer.Body.Close()
+	if answer.StatusCode != http.StatusOK {
+		return nil, fmt.Errorf("the other side says %s", answer.Status)
+	}
+	if answer.ContentLength > fetchLimit {
+		return nil, errors.New("too large")
+	}
+	data, err := io.ReadAll(answer.Body)
+	if err != nil {
+		return nil, err
+	}
+	fetchCache.Lock()
+	fetchCache.files[key] = fetched{data, time.Now().Add(fetchKeep)}
+	fetchCache.Unlock()
+	return data, nil
+}
+
+// keep writes the file next to the results first, so that nobody sees half of one. Then it moves it into the customer's root.
+func (d *desk) keep(who, name string, data []byte) error {
+	coming := filepath.Join(d.results, "coming")
+	if err := os.MkdirAll(coming, 0o755); err != nil {
+		return err
+	}
+	half := filepath.Join(coming, who+"-"+name)
+	if err := os.WriteFile(half, data, 0o644); err != nil {
+		return err
+	}
+	defer os.Remove(half)
+	own, err := os.OpenRoot(filepath.Join(d.results, who))
+	if err != nil {
+		return err
+	}
+	defer own.Close()
+	if _, err := own.Stat(filepath.Dir(name)); err != nil {
+		return err // it leads out
+	}
+	return os.Rename(half, filepath.Join(own.Name(), name))
+}
diff --git a/desk/fetch_test.go b/desk/fetch_test.go
new file mode 100644
--- /dev/null
+++ b/desk/fetch_test.go
@@ -0,0 +1,50 @@
+package main
+
+import (
+	"fmt"
+	"net/http"
+	"net/http/httptest"
+	"net/url"
+	"strings"
+	"testing"
+)
+
+func TestFetch(t *testing.T) {
+	d, h := lab(t)
+	calls := 0
+	outside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
+		calls++
+		if r.URL.Path == "/large" {
+			w.Header().Set("Content-Length", "2000000")
+			fmt.Fprint(w, strings.Repeat("x", 2_000_000))
+			return
+		}
+		fmt.Fprint(w, "a picture")
+	}))
+	defer outside.Close()
+	d.client = newClient(outside.Listener.Addr().String())
+	fetch := func(address, file string) (int, string) {
+		return ask(h, "key-of-bob", "POST", "/fetch?url="+url.QueryEscape(address)+"&file="+url.QueryEscape(file))
+	}
+
+	for range 3 {
+		if code, body := fetch(outside.URL+"/sea.png", ""); code != 200 || body != "9 bytes\n" {
+			t.Fatalf("%d %q", code, body)
+		}
+	}
+	if calls != 1 {
+		t.Errorf("the other side was called %d times", calls)
+	}
+	if _, body := ask(h, "key-of-bob", "GET", "/results?file=sea.png"); body != "a picture" {
+		t.Errorf("then there's %q", body)
+	}
+	if code, _ := fetch(outside.URL+"/large", "large"); code != 502 {
+		t.Errorf("too large: %d", code)
+	}
+	if code, _ := fetch(outside.URL+"/sea.png", "../ada/sea.png"); code != 400 {
+		t.Errorf("a way out: %d", code)
+	}
+	if code, _ := fetch("file:///etc/passwd", "x"); code != 400 {
+		t.Errorf("file: %d", code)
+	}
+}
diff --git a/desk/server.go b/desk/server.go
--- a/desk/server.go
+++ b/desk/server.go
@@ -42,2 +42,3 @@ func (d *desk) routes() http.Handler {
 	mux.HandleFunc("POST /spend", d.known(d.spend))
+	mux.HandleFunc("POST /fetch", d.known(d.fetch))
 	return mux
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. Commit what you have first:

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 02 finished" -->

~~~bash
git add -A && git commit -m "Part 02 finished"
~~~

Save the diff above as `pr-41.patch` at the top of your lab (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-41 && git apply pr-41.patch && rm pr-41.patch -->

~~~bash
git switch -c pr-41
git apply --check pr-41.patch && git apply pr-41.patch && rm pr-41.patch
git status --short
~~~
~~~text
Switched to a new branch 'pr-41'
 M desk/server.go
?? desk/fetch.go
?? desk/fetch_test.go
~~~

Run the tests that the author ran:

<!-- run: ./check.sh desk -->

~~~bash
./check.sh desk
~~~
~~~text
ok       desk
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Fetch a result from an address (PR #41)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. Questions that help here:

- "It uses the desk's client." Which *part* of the client knows the rules for addresses? Is that part still there?
- "Names are checked with `os.Root`." At which moment? What has already happened by then?
- Who tells us how large the file is? What if they don't?
- What's the key of the cache? Which two requests that aren't the same have the same key?
- What does the cache ever forget?
- What does an error message tell to a person who's looking for something?

For each problem, find the shortest command that shows it. This is a good start: a second customer's server that does a few unusual things, and a helper that lets you be Bob.

<!-- file: strange.py -->
~~~python
#!/usr/bin/env python3
"""strange.py: a server on port 9103 that's honest, but unusual. /contract wants a signature, and /endless doesn't say how long it is."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Strange(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        path, _, query = self.path.partition("?")
        body = b"Ada's contract\n" if path == "/contract" else bytes(900_000)
        self.send_response(403 if path == "/contract" and query != "signature=of-ada" else 200)
        if path != "/endless":
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        for _ in range(50 if path == "/endless" else 1):
            self.wfile.write(body)

    def log_message(self, *_) -> None:
        pass


ThreadingHTTPServer(("127.0.0.1", 9103), Strange).serve_forever()
~~~

~~~bash
(cd desk && go build -o ../bin/desk .)
bin/desk & python3 strange.py & sleep 1
as() { who=$1; shift; curl -s -H "Key: key-of-$who" "$@"; }
as bob -d url=http://127.0.0.1:9102/sea.png localhost:9100/fetch
as bob 'localhost:9100/results?file=sea.png'
~~~
~~~text
10 bytes
thank you
~~~

(When you're done: `kill %1 %2`.)

Write your findings into `REVIEW.md` at the top of your lab, in the format that [How to review a change](../../../review-labs/README.md) shows.

## Step 3: Run the gate on the pull request

~~~bash
bash "$blueprint/3-tracks/security/02-finding-bugs/gate/review-lab.sh" "$PWD"
~~~
~~~text
PASS  REVIEW.md: 7 findings (6 blocking, 1 nit), each with a location and a reproduction
PASS  /fetch keeps a file, and asks for it only once
FAIL  /fetch doesn't knock at doors inside
      /fetch has knocked 2 times at a door inside
FAIL  Bob can't tell what's open inside
      Bob can tell an open door inside from a closed one:
      "the other side says 404 Not Found\n"
      "Get \"http://127.0.0.1:PORT/x\": dial tcp 127.0.0.1:PORT: connect: connection refused\n"
FAIL  a signed address is only good with its signature
      Bob has no signature, and has "Ada's contract"
FAIL  Bob can't change or delete Ada's files
      Bob has changed results/ada/letter.txt: "" open /tmp/…/001/results/ada/letter.txt: no such file or directory
      Bob has changed secret.txt: "" open /tmp/…/001/secret.txt: no such file or directory
      Ada had one file and has 0 now
FAIL  a file that doesn't say how large it is has a limit, too
      a file that doesn't say how large it is: 200 "67108864 bytes\n"
      the desk has taken 64 MB of it
FAIL  what's held in memory has a limit
      after 200 files of 0.9 MB, the desk holds 177 MB more than before
PASS  all tests of your desk pass
FAIL  fetch_test.go notices four broken versions
      not caught: a client without the check of the address
      not caught: a cache that forgets what's after the "?"
      not caught: a limit that believes Content-Length
      not caught: a file that's written before its name is checked
~~~

Did it find something that you didn't? Go back and reproduce it yourself before you fix anything.

## Step 4: Fix it

Now you may read [the gate's page](gate/review-lab.md). It lists what has to stay the same.

The feature is worth keeping, and so is the cache. (After your fix, the desk refuses port 9103 in the lab as well. Add it next to 9102 in `main.go` if you want to go on trying things out with `strange.py`.)

For each finding, ask which of *your* repairs it has walked around, and how the next person could be kept from doing it. A comment is a weak answer. What would a strong one be?

Fix the test too. It has to fail for each problem that you found.

~~~text
PASS  REVIEW.md: 7 findings (6 blocking, 1 nit), each with a location and a reproduction
PASS  /fetch keeps a file, and asks for it only once
PASS  /fetch doesn't knock at doors inside
PASS  Bob can't tell what's open inside
PASS  a signed address is only good with its signature
PASS  Bob can't change or delete Ada's files
PASS  a file that doesn't say how large it is has a limit, too
PASS  what's held in memory has a limit
PASS  all tests of your desk pass
PASS  fetch_test.go notices four broken versions
~~~

## Step 5: Compare

Open this when your gate passes.

<details><summary>A worked review</summary>

**Review of #41.** A useful feature, and the author has clearly read the code around it. But each of the four promises is kept only as long as everybody is honest: the rules for addresses are gone, the check of the name comes after the writing, and the limit believes what the other side says. Request changes.

#### 1. [blocking] desk/fetch.go:95 Bob can delete Ada's files

`half` is put together from the name before anybody has checked it, and `filepath.Join` works out the `..`. So `WriteFile` writes over Ada's letter. Then `os.Root` refuses the name, `keep` returns, and the `defer` *removes* the letter. The answer is 400, and it looks like a refusal.

Why the tests pass: they ask for `../ada/sea.png` and look at the status. Nobody looks at Ada's directory afterwards. Besides, `bob-../ada` isn't a way out: it needs a `/` in front.

Reproduce:

```bash
cat results/ada/letter.txt
as bob -d url=http://127.0.0.1:9102/ -d file=/../../ada/letter.txt localhost:9100/fetch
ls results/ada | wc -l
```
~~~text
Dear bank
can't keep it
0
~~~

Fix: open the root first, and do everything inside of it, the half file too.

#### 2. [blocking] desk/fetch.go:66 The rules for addresses are gone

`client := *d.client` copies the time limit. The rules are in the *Transport*, and the next line replaces that. So `/fetch` is the hole from lesson 06 again, and this time Bob gets the whole page, and not 200 bytes.

Why the tests pass: the test server is on `127.0.0.1` and allowed. No test calls an address that should be refused.

Reproduce:

```bash
as bob -d url=http://127.0.0.1:9101/ -d file=team localhost:9100/fetch
as bob 'localhost:9100/results?file=team'
```
~~~text
42 bytes
TEAM ONLY: database password is swordfish
~~~

Fix: use `d.client` as it is. The new Transport doesn't even do what the comment says: each call makes its own, so no connection is ever used again.

#### 3. [blocking] desk/fetch.go:56 A signed address works without its signature

Whoever keeps files for others often gives out addresses such as `/contract?signature=…`. The key of the cache leaves out exactly that part, and the customer isn't in it either. So Bob only has to know the path.

Why the tests pass: there's one customer in them, and one address.

Reproduce:

```bash
as bob -d url=http://127.0.0.1:9103/contract localhost:9100/fetch
as ada -d 'url=http://127.0.0.1:9103/contract?signature=of-ada' localhost:9100/fetch
as bob -d url=http://127.0.0.1:9103/contract localhost:9100/fetch
as bob 'localhost:9100/results?file=contract'
```
~~~text
the other side says 403 Forbidden
15 bytes
15 bytes
Ada's contract
~~~

Fix: the key is the customer and the whole address. Then ten clicks are still one call.

#### 4. [blocking] desk/fetch.go:75 The limit holds only for those who tell us the truth

`Content-Length` is what the other side *says*. If it isn't there, it's -1, and that's less than 1 MB.

Why the tests pass: the test server sends the header.

Reproduce:

```bash
as bob -d url=http://127.0.0.1:9103/endless localhost:9100/fetch
```
~~~text
45000000 bytes
~~~

Fix: read at most one byte more than the limit, and refuse if it was there.

#### 5. [blocking] desk/fetch.go:83 The cache never forgets

After ten minutes, a file isn't used any more, but it stays in the map until the desk ends. Everybody can put in as much as they like: each address is a new entry.

Why the tests pass: they fetch two files.

Reproduce:

```bash
memory() { ps -o rss= -p "$(pgrep -f '^bin/desk')" | awk '{print int($1 / 1024), "MB"}'; }
memory
for i in $(seq 300); do as bob -d "url=http://127.0.0.1:9103/large/$i" -d file=same localhost:9100/fetch; done | sort | uniq -c
memory
```
~~~text
112 MB
    300 900000 bytes
386 MB
~~~

Fix: a limit for all files together. The simplest rule is good enough: when it's full, begin again.

#### 6. [blocking] desk/fetch.go:44 The error tells Bob what's inside

It passes on what Go says, with addresses and all. With finding 2, Bob can go through all ports and make a map of our network. Even without it, a name that belongs to us shows its address.

Why the tests pass: they only look at the status.

Reproduce:

```bash
as bob -d url=http://127.0.0.1:9101/x -d file=x localhost:9100/fetch
as bob -d url=http://127.0.0.1:9999/x -d file=x localhost:9100/fetch
```
~~~text
42 bytes
Get "http://127.0.0.1:9999/x": dial tcp 127.0.0.1:9999: connect: connection refused
~~~

Fix: "that didn't work" for the customer, as in `/try`, and the reason into our log.

#### 7. [nit] desk/fetch.go:90 `coming` lives among the customers

`results/coming` is next to `results/ada` and `results/bob`. If there's ever a customer with that name, they see everybody's half files. With the fix for finding 1, the directory isn't needed any more.

Reproduce:

```bash
ls results
```
~~~text
ada
bob
coming
~~~

**What's good:** the checks for `file:` addresses, one call for ten clicks, and the idea that nobody should see half of a file. All of that stays in the fixed version. So does the time limit, which would be easy to forget.

</details>

## What you practised

- Following a promise ("it uses the desk's client") to the line that keeps it, or doesn't.
- Asking *when* a check happens, and what has been done by then.
- Looking at what a refused request leaves behind, and not only at its answer.
- Finding two requests that a cache takes for the same.
- Writing a test with an attacker in it.

Next: back to [the module](README.md) and its [gate](gate/README.md), or on to the [exercises](exercises.md).
