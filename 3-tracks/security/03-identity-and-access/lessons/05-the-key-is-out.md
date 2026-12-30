# 05 The key is out

## The problem

Your workers have no keys any more. Your customers do. They call your API from their own machines, where you have no agent. So you give them a key, and one day it's in a public repository.

Most people then do the wrong thing first. They delete the file, or they rewrite the history. In the meantime the key still works. Others do the right thing, press "revoke", see "revoked", and go home. Does the key still work? They don't know. They've read a word on a screen.

## The mental model

- **A key that's been public is lost.** You can't make it secret again. You can only make it worthless.
- **First end it, then prove that it's dead, then clean up.** Cleaning up is the least urgent of the three.
- **"Revoked" is a line in a database. "Dead" is the answer of every program that accepts the key.** Between the two are caches.
- **A key that can be recognised can be found.** If it begins with your letters and carries a checksum, then a scanner can tell it from noise, without asking you.
- **Git forgets nothing for a long time.** A commit that no branch shows is still there.

## The pattern

Make keys that a machine recognises. Keep only a hash. Know who has used each one. And practise the day when one gets out, before it comes.

## Build it

### Step 1. A key with a face

<!-- file: internal/apikey/apikey.go -->
~~~go
// Package apikey makes keys that can be recognised: by a person, by a scanner, and without asking anybody.
package apikey

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"errors"
	"regexp"
)

// A key looks like kl_ID_SECRETCHECK: 10 letters that may be shown, 26 that may not, and 6 that are computed from the rest.
var pattern = regexp.MustCompile(`kl_([A-Z2-7]{10})_([A-Z2-7]{26})([A-Z2-7]{6})`)

func check(id, secret string) string {
	sum := sha256.Sum256([]byte("kl_" + id + "_" + secret))
	return base32.StdEncoding.EncodeToString(sum[:])[:6]
}

func New() (key, id string) {
	id, secret := rand.Text()[:10], rand.Text() // 26 letters, 130 bits
	return "kl_" + id + "_" + secret + check(id, secret), id
}

// Hash is what the database keeps.
func Hash(key string) []byte {
	sum := sha256.Sum256([]byte(key))
	return sum[:]
}

// ID reads the part that may be shown. A typo ends here, before anybody asks the database.
func ID(key string) (string, error) {
	m := pattern.FindStringSubmatch(key)
	if m == nil || m[0] != key || check(m[1], m[2]) != m[3] {
		return "", errors.New("not one of our keys")
	}
	return m[1], nil
}

// Find returns the IDs of all real keys in a text. What only looks like a key has the wrong last six letters.
func Find(text []byte) (ids []string, lookalikes int) {
	for _, m := range pattern.FindAll(text, -1) {
		if id, err := ID(string(m)); err == nil {
			ids = append(ids, id)
		} else {
			lookalikes++
		}
	}
	return ids, lookalikes
}
~~~

Three parts, for three readers. The ID is for people: it may be in a log, in a ticket, in this lesson. The secret has 130 random bits. The last six letters are a checksum. It isn't there for security, because anybody can compute it. It's there so that `Find` is nearly never wrong: a random text that looks like a key has the right checksum once in a thousand million times.

<!-- file: internal/apikey/apikey_test.go -->
~~~go
package apikey

import (
	"strings"
	"testing"
)

func TestKeys(t *testing.T) {
	key, id := New()
	if got, err := ID(key); err != nil || got != id {
		t.Fatal(got, err)
	}
	for i := range key {
		for _, letter := range "AZ27_k" {
			typo := key[:i] + string(letter) + key[i+1:]
			if _, err := ID(typo); typo != key && err == nil {
				t.Errorf("a typo at %d wasn't noticed", i)
			}
		}
	}
	if _, err := ID(key + "\n"); err == nil {
		t.Error("something after the key is part of the key")
	}
	ids, lookalikes := Find([]byte("export KEY='" + key + "' # not kl_AAAAAAAAAA_" + strings.Repeat("A", 32)))
	if len(ids) != 1 || ids[0] != id || lookalikes != 1 {
		t.Error(ids, lookalikes)
	}
}
~~~

### Step 2. Who may do what with keys

<!-- file: db/keys.sql -->
~~~sql
CREATE TABLE api_keys (
    id text PRIMARY KEY,
    owner text NOT NULL,
    hash bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz
);
CREATE TABLE key_uses (key_id text NOT NULL REFERENCES api_keys, at timestamptz NOT NULL DEFAULT now(), address inet NOT NULL, path text NOT NULL);
-- The API looks keys up and writes down their use. It can't make one, and it can't bring one back.
CREATE ROLE api LOGIN PASSWORD :'api';
GRANT SELECT ON api_keys TO api;
GRANT INSERT ON key_uses TO api;
CREATE ROLE keymaster LOGIN PASSWORD :'keymaster';
GRANT SELECT, INSERT ON api_keys TO keymaster;
GRANT UPDATE (revoked_at) ON api_keys TO keymaster;
GRANT SELECT ON key_uses TO keymaster;
~~~

Look at the grants. The API can't make a key. And `keymaster` can only write one single column. If somebody takes over the API, they can't leave a key for themselves to come back with.

<!-- file: ops/keys.sh -->
~~~bash
#!/usr/bin/env bash
# keys.sh: adds the tables for API keys to the lab's database, and two logins to .lab.env.
set -euo pipefail
cd "$(dirname "$0")/.."
. ./.lab.env
api=$(openssl rand -hex 16) keymaster=$(openssl rand -hex 16)
docker exec -i keys-pg psql -q -U postgres -v ON_ERROR_STOP=1 -v api="$api" -v keymaster="$keymaster" < db/keys.sql
for who in api keymaster; do
    echo "export ${who^^}_DB_URL=\"${DB_ADDRESS/:\/\//:\/\/$who:${!who}@}\"" >> .lab.env
done
~~~

<!-- file: cmd/keyctl/main.go -->
~~~go
// keyctl new OWNER | list | used ID | revoke ID
package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/jackc/pgx/v5"

	"keys/internal/apikey"
)

func main() {
	log.SetFlags(0)
	args := append(os.Args[1:], "", "")
	ctx := context.Background()
	db, err := pgx.Connect(ctx, os.Getenv("KEYMASTER_DB_URL"))
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close(ctx)
	switch what := args[1]; args[0] {
	case "new":
		key, id := apikey.New()
		if _, err = db.Exec(ctx, "INSERT INTO api_keys (id, owner, hash, expires_at) VALUES ($1, $2, $3, now() + interval '90 days')", id, what, apikey.Hash(key)); err == nil {
			fmt.Println(key) // the only time that anybody sees it
		}
	case "list":
		show(ctx, db, `SELECT id, owner, CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at < now() THEN 'too old' ELSE 'works' END FROM api_keys ORDER BY created_at`)
	case "used":
		show(ctx, db, `SELECT host(address), path, count(*) || ' times, last ' || date_trunc('second', now() - max(at)) || ' ago' FROM key_uses WHERE key_id = $1 GROUP BY 1, 2 ORDER BY 1, 2`, what)
	case "revoke":
		var at time.Time
		if err = db.QueryRow(ctx, "UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 RETURNING revoked_at", what).Scan(&at); err == nil {
			fmt.Println("revoked", what)
		}
	default:
		log.Fatal("keyctl new OWNER | list | used ID | revoke ID")
	}
	if err != nil {
		log.Fatal(err)
	}
}

func show(ctx context.Context, db *pgx.Conn, query string, args ...any) {
	rows, err := db.Query(ctx, query, args...)
	if err != nil {
		log.Fatal(err)
	}
	var a, b, c string
	if _, err := pgx.ForEachRow(rows, []any{&a, &b, &c}, func() error {
		fmt.Printf("%-12s %-10s %s\n", a, b, c)
		return nil
	}); err != nil {
		log.Fatal(err)
	}
}
~~~

The key is printed once. After that, not even you can find out what it was.

### Step 3. An API that asks for it

<!-- file: cmd/api/main.go -->
~~~go
// api answers whoever has a key. It remembers each key for a while, because it doesn't want to ask the database each time.
package main

import (
	"context"
	"crypto/subtle"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"keys/internal/apikey"
)

type entry struct {
	owner  string
	hash   []byte
	ends   time.Time
	loaded time.Time
}

type api struct {
	db   *pgxpool.Pool
	keep time.Duration
	mu   sync.Mutex
	seen map[string]entry
}

var errNo = errors.New("no such key")

func (a *api) find(ctx context.Context, id string) (entry, error) {
	a.mu.Lock()
	e, ok := a.seen[id]
	a.mu.Unlock()
	if ok && time.Since(e.loaded) < a.keep {
		return e, nil
	}
	e = entry{loaded: time.Now()}
	err := a.db.QueryRow(ctx, "SELECT owner, hash, expires_at FROM api_keys WHERE id = $1 AND revoked_at IS NULL", id).Scan(&e.owner, &e.hash, &e.ends)
	if errors.Is(err, pgx.ErrNoRows) {
		return e, errNo
	}
	if err == nil {
		a.mu.Lock()
		a.seen[id] = e
		a.mu.Unlock()
	}
	return e, err
}

func (a *api) who(ctx context.Context, key string) (id, owner string, err error) {
	if id, err = apikey.ID(key); err != nil {
		return "", "", errNo
	}
	e, err := a.find(ctx, id)
	if err != nil {
		return "", "", err
	}
	if subtle.ConstantTimeCompare(e.hash, apikey.Hash(key)) != 1 || time.Now().After(e.ends) {
		return "", "", errNo
	}
	return id, e.owner, nil
}

func (a *api) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	id, owner, err := a.who(r.Context(), strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
	if errors.Is(err, errNo) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if err == nil {
		from, _, _ := net.SplitHostPort(r.RemoteAddr)
		_, err = a.db.Exec(r.Context(), "INSERT INTO key_uses (key_id, address, path) VALUES ($1, $2, $3)", id, from, r.URL.Path)
	}
	if err != nil {
		log.Print(err)
		http.Error(w, "try again later", http.StatusServiceUnavailable)
		return
	}
	fmt.Fprintf(w, "hello %s\n", owner)
}

func main() {
	at := flag.String("at", "127.0.0.1:9301", "where to listen")
	keep := flag.Duration("keep", 20*time.Second, "how long to remember a key")
	flag.Parse()
	db, err := pgxpool.New(context.Background(), os.Getenv("API_DB_URL"))
	if err != nil {
		log.Fatal(err)
	}
	log.Fatal(http.ListenAndServe(*at, &api{db: db, keep: *keep, seen: map[string]entry{}}))
}
~~~

It remembers a key for 20 seconds, so that a busy customer doesn't cost a query each time. Nearly every API does something like this. Remember it, too.

### Step 4. Prove it's dead

<!-- file: cmd/dead/main.go -->
~~~go
// dead ADDRESS...: reads a key from its input, and asks every copy of the API until all of them have said no for two seconds.
package main

import (
	"bufio"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

func main() {
	log.SetFlags(0)
	most := flag.Duration("most", 40*time.Second, "how long to wait")
	flag.Parse()
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	key := strings.TrimSpace(line)
	if key == "" || flag.NArg() == 0 {
		log.Fatal("dead ADDRESS... < KEY ", err)
	}
	began := time.Now()
	yes, last := map[string]int{}, map[string]time.Duration{}
	client := http.Client{Timeout: 2 * time.Second}
	quiet := began
	for time.Since(quiet) < 2*time.Second {
		if time.Since(began) > *most {
			log.Fatalf("STILL ALIVE after %s", most)
		}
		for _, at := range flag.Args() {
			r, err := http.NewRequest("GET", "http://"+at+"/", nil)
			if err != nil {
				log.Fatal(err)
			}
			r.Header.Set("Authorization", "Bearer "+key)
			answer, err := client.Do(r)
			if err != nil {
				log.Fatalf("NOT PROVEN: %s doesn't answer", at) // silence isn't a no
			}
			answer.Body.Close()
			switch answer.StatusCode {
			case http.StatusUnauthorized:
			case http.StatusOK:
				yes[at], last[at], quiet = yes[at]+1, time.Since(began), time.Now()
			default:
				quiet = time.Now() // neither a yes nor a no
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	for _, at := range flag.Args() {
		fmt.Printf("%s  %3d times yes, the last one after %.1f s\n", at, yes[at], last[at].Seconds())
	}
	fmt.Println("dead")
}
~~~

Three answers count as three different things. "Unauthorized" is a no. "Hello" is a yes. And no answer at all is *not proven*: a copy that's just restarting will be back in a moment, with its own idea of who's welcome. The key comes in through the input, and not as an argument. Arguments are visible to everybody on the machine.

<!-- file: ops/apis.sh -->
~~~bash
#!/usr/bin/env bash
# apis.sh COMMAND...: starts two copies of the API, runs the command, and stops them again.
set -euo pipefail
cd "$(dirname "$0")/.."
. ./.lab.env
mkdir -p run
bin/api --at 127.0.0.1:9301 2> run/api1.log & one=$!
bin/api --at 127.0.0.1:9302 2> run/api2.log & two=$!
trap 'kill $one $two 2> /dev/null' EXIT
for at in 9301 9302; do until curl -s -o /dev/null 127.0.0.1:$at; do sleep 0.1; done; done
sleep 0.3
"$@"
~~~

<!-- file: ops/drill.sh -->
~~~bash
#!/usr/bin/env bash
# drill.sh: a key gets out, a stranger uses it, and you end it. Run it with ops/apis.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
key=$(bin/keyctl new shop)
id=${key:3:10}
use() { curl -s -H "Authorization: Bearer $key" "$@"; }
use 127.0.0.1:9301/orders
use 127.0.0.1:9302/orders
use --interface 127.0.0.2 127.0.0.1:9302/invoices # somebody else, from somewhere else
echo "-- who has used it?"
bin/keyctl used "$id"
echo "-- end it"
bin/keyctl revoke "$id"
bin/dead 127.0.0.1:9301 127.0.0.1:9302 <<< "$key"
~~~

<!-- run: chmod +x ops/*.sh && go vet ./... && go test -count=1 ./internal/apikey && go build -o bin/ ./cmd/... && ops/lab.sh start && ops/keys.sh && ops/apis.sh ops/drill.sh -->

~~~bash
chmod +x ops/*.sh
go vet ./... && go test -count=1 ./internal/apikey
go build -o bin/ ./cmd/...
ops/lab.sh start && ops/keys.sh
ops/apis.sh ops/drill.sh
~~~

~~~text
$ chmod +x ops/*.sh
$ go vet ./... && go test -count=1 ./internal/apikey
ok  	keys/internal/apikey	0.005s
$ go build -o bin/ ./cmd/...
$ ops/lab.sh start && ops/keys.sh
PostgreSQL is at 127.0.0.1:32827
$ ops/apis.sh ops/drill.sh
hello shop
hello shop
hello shop
-- who has used it?
127.0.0.1    /orders    2 times, last 00:00:00 ago
127.0.0.2    /invoices  1 times, last 00:00:00 ago
-- end it
revoked 54SY3H2TFI
127.0.0.1:9301  339 times yes, the last one after 19.8 s
127.0.0.1:9302  340 times yes, the last one after 19.9 s
dead
~~~

There's a stranger at `127.0.0.2`, looking at invoices. That's what the table of uses is for. The first question after a leak is always "has somebody used it, and for what?" If you don't write it down now, then you'll never know.

And look at the last lines. `keyctl` said "revoked", and **for twenty seconds more, the key was as good as ever.** A script can copy a lot in twenty seconds.

### Step 5. Tell everybody

You could remember keys for one second only. Then you'd have twenty times as many queries, and still a second. It's better if the database *tells* the copies. PostgreSQL can do that: `NOTIFY` sends a word, and everybody who has said `LISTEN` gets it.

<!-- edit: cmd/keyctl/main.go -->
~~~go
		if err = db.QueryRow(ctx, "UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 RETURNING revoked_at", what).Scan(&at); err == nil {
~~~
~~~go
		if err = db.QueryRow(ctx, "UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 RETURNING revoked_at, pg_notify('key_revoked', id)::text", what).Scan(&at, nil); err == nil {
~~~

<!-- edit: cmd/api/main.go -->
~~~go
	db   *pgxpool.Pool
	keep time.Duration
	mu   sync.Mutex
	seen map[string]entry
~~~
~~~go
	db    *pgxpool.Pool
	keep  time.Duration
	mu    sync.Mutex
	seen  map[string]entry
	hears bool // the database can tell us about revoked keys
	news  int  // how often seen has lost something
~~~

<!-- edit: cmd/api/main.go -->
~~~go
	e, ok := a.seen[id]
~~~
~~~go
	e, ok := a.seen[id]
	ok = ok && a.hears
	news := a.news
~~~

<!-- edit: cmd/api/main.go -->
~~~go
		a.seen[id] = e
		a.mu.Unlock()
	}
	return e, err
~~~
~~~go
		if a.news == news { // or else this answer may be older than the news
			a.seen[id] = e
		}
		a.mu.Unlock()
	}
	return e, err
}

func (a *api) forget(id string, hears bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.hears = hears
	a.news++
	if id == "" {
		clear(a.seen)
	}
	delete(a.seen, id)
}

// listen waits for revoked keys. While it can't hear, nothing is taken from memory.
func (a *api) listen(ctx context.Context) error {
	defer a.forget("", false)
	db, err := pgx.ConnectConfig(ctx, a.db.Config().ConnConfig)
	if err != nil {
		return err
	}
	defer db.Close(ctx)
	if _, err := db.Exec(ctx, "LISTEN key_revoked"); err != nil {
		return err
	}
	a.forget("", true)
	for {
		n, err := db.WaitForNotification(ctx)
		if err != nil {
			return err
		}
		a.forget(n.Payload, true)
	}
~~~

<!-- edit: cmd/api/main.go -->
~~~go
	log.Fatal(http.ListenAndServe(*at, &api{db: db, keep: *keep, seen: map[string]entry{}}))
~~~
~~~go
	a := &api{db: db, keep: *keep, seen: map[string]entry{}}
	go func() {
		for {
			log.Print("can't hear about revoked keys: ", a.listen(context.Background()))
			time.Sleep(time.Second)
		}
	}()
	log.Fatal(http.ListenAndServe(*at, a))
~~~

<!-- file: cmd/api/main_test.go -->
~~~go
package main

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"keys/internal/apikey"
)

func TestARevokedKeyIsDead(t *testing.T) {
	if os.Getenv("API_DB_URL") == "" {
		t.Skip("no database: . ./.lab.env")
	}
	ctx := t.Context()
	db, err := pgxpool.New(ctx, os.Getenv("API_DB_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	master, err := pgx.Connect(ctx, os.Getenv("KEYMASTER_DB_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer master.Close(context.Background())

	for name, listens := range map[string]bool{"it listens": true, "it can't hear anything": false} {
		t.Run(name, func(t *testing.T) {
			ctx, stop := context.WithCancel(ctx)
			ended := make(chan error, 1)
			a := &api{db: db, keep: time.Hour, seen: map[string]entry{}}
			if listens {
				go func() { ended <- a.listen(ctx) }()
				time.Sleep(200 * time.Millisecond)
			}
			key, id := apikey.New()
			if _, err := master.Exec(ctx, "INSERT INTO api_keys (id, owner, hash, expires_at) VALUES ($1, 'test', $2, now() + interval '1 hour')", id, apikey.Hash(key)); err != nil {
				t.Fatal(err)
			}
			if _, _, err := a.who(ctx, key); err != nil {
				t.Fatal(err)
			}
			if _, err := master.Exec(ctx, "UPDATE api_keys SET revoked_at = now() WHERE id = $1", id); err != nil {
				t.Fatal(err)
			}
			if listens { // nobody has said a word yet, so it still believes its memory
				if _, _, err := a.who(ctx, key); err != nil {
					t.Fatal("it doesn't remember anything, so this test says nothing: ", err)
				}
				if _, err := master.Exec(ctx, "SELECT pg_notify('key_revoked', $1)", id); err != nil {
					t.Fatal(err)
				}
				time.Sleep(100 * time.Millisecond)
			}
			if _, _, err := a.who(ctx, key); err != errNo {
				t.Error("the key is still alive: ", err)
			}
			stop()
			if listens {
				if <-ended; a.hears || len(a.seen) > 0 {
					t.Error("it has stopped listening, and still believes its memory")
				}
			}
		})
	}
}
~~~

A message can get lost, and a connection can break. So what does the API do while it can't hear? It doesn't use its memory, and asks each time. It gets slower, and it doesn't get wrong. And the 20 seconds are still there, as a limit for the case that nobody has thought of.

<!-- run: . ./.lab.env && go vet ./... && go test -count=1 ./cmd/api && go build -o bin/ ./cmd/... && ops/apis.sh ops/drill.sh | tail -4 -->

~~~bash
. ./.lab.env
go vet ./... && go test -count=1 ./cmd/api
go build -o bin/ ./cmd/...
ops/apis.sh ops/drill.sh | tail -4
~~~

~~~text
$ . ./.lab.env
$ go vet ./... && go test -count=1 ./cmd/api
ok  	keys/cmd/api	0.354s
$ go build -o bin/ ./cmd/...
$ ops/apis.sh ops/drill.sh | tail -4
revoked KH4VJ42XHH
127.0.0.1:9301    0 times yes, the last one after 0.0 s
127.0.0.1:9302    0 times yes, the last one after 0.0 s
dead
~~~

Now "revoked" and "dead" are the same moment. The first test in that file is worth a second look: before the message, it checks that the API still says *yes*. Without that line, the test would also be green for an API that remembers nothing.

### Step 6. Find them

A customer's repository. Bob has put three keys into it, and he has cleaned up after himself:

<!-- file: ops/leak.sh -->
~~~bash
#!/usr/bin/env bash
# leak.sh KEY1 KEY2 KEY3: a customer's repository in run/shop, with three keys in it. No branch shows the first two any more.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf run/shop && git init -q -b main run/shop && cd run/shop
commit() { git add -A && git -c user.name=Bob -c user.email=bob@example.com commit -q "$@"; }
echo 'Put your key into KEY, for example kl_EXAMPLEKEY_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' > README.md
commit -m "Start"
echo "curl -H 'Authorization: Bearer $1' api.example.com" > sync.sh
commit -m "Sync the orders"
echo "curl -H \"Authorization: Bearer \$KEY\" api.example.com" > sync.sh
commit -m "Take the key out"
echo "KEY=$2" > .env
commit -m "Settings"
git rm -q --cached .env && echo .env > .gitignore && rm .env
commit --amend -m "Settings"
mkdir deploy && printf 'apiVersion: v1\nkind: Secret\nmetadata: {name: sync}\ndata:\n  key: %s\n' "$(printf %s "$3" | base64 -w0)" > deploy/secret.yaml
commit -m "Deploy to Kubernetes"
~~~

<!-- file: cmd/findkeys/main.go -->
~~~go
// findkeys DIR: looks for our keys in everything that a Git repository still has, also in what no branch shows any more.
package main

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"strings"

	"keys/internal/apikey"
)

func git(dir string, args ...string) []byte {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		log.Fatal(err)
	}
	return out
}

func main() {
	log.SetFlags(0)
	if len(os.Args) != 2 {
		log.Fatal("findkeys DIR")
	}
	dir := os.Args[1]
	paths := map[string]string{} // what a branch or a tag can reach, and its path
	for line := range strings.Lines(string(git(dir, "rev-list", "--all", "--objects"))) {
		object, path, _ := strings.Cut(strings.TrimSpace(line), " ")
		paths[object] = path
	}

	cmd := exec.Command("git", "-C", dir, "cat-file", "--batch-all-objects", "--batch")
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		log.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		log.Fatal(err)
	}
	in := bufio.NewReaderSize(pipe, 1<<20)
	objects, found, lookalikes := 0, 0, 0
	for {
		var object, kind string
		var size int64
		if _, err := fmt.Fscanf(in, "%s %s %d\n", &object, &kind, &size); err == io.EOF {
			break
		} else if err != nil {
			log.Fatal(err)
		}
		var text bytes.Buffer
		if _, err := io.CopyN(&text, in, size); err != nil {
			log.Fatal(err)
		}
		if _, err := in.Discard(1); err != nil {
			log.Fatal(err)
		}
		objects++
		ids, not := apikey.Find(text.Bytes())
		lookalikes += not
		path, reachable := paths[object]
		for _, id := range ids {
			found++
			where := path
			if kind != "blob" {
				where = "the message of a " + kind
			}
			if !reachable {
				where = "in no branch, but still there"
			}
			fmt.Printf("%s  %s %s  %s\n", id, kind, object[:10], where)
		}
	}
	if err := cmd.Wait(); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("%d objects, %d keys, %d that only look like one\n", objects, found, lookalikes)
	if found > 0 {
		os.Exit(1)
	}
}
~~~

`git cat-file --batch-all-objects` gives you every object that the repository has. It doesn't matter if a branch leads to it.

<!-- run: . ./.lab.env && chmod +x ops/leak.sh && go build -o bin/ ./cmd/findkeys && ops/leak.sh "$(bin/keyctl new shop)" "$(bin/keyctl new shop)" "$(bin/keyctl new shop)" && git -C run/shop log --oneline && grep -rn kl_ run/shop --exclude-dir=.git && { bin/findkeys run/shop || echo "exit $?"; } -->

~~~bash
. ./.lab.env
chmod +x ops/leak.sh && go build -o bin/ ./cmd/findkeys
ops/leak.sh "$(bin/keyctl new shop)" "$(bin/keyctl new shop)" "$(bin/keyctl new shop)"
git -C run/shop log --oneline
grep -rn kl_ run/shop --exclude-dir=.git
bin/findkeys run/shop || echo "exit $?"
~~~

~~~text
$ . ./.lab.env
$ chmod +x ops/leak.sh && go build -o bin/ ./cmd/findkeys
$ ops/leak.sh "$(bin/keyctl new shop)" "$(bin/keyctl new shop)" "$(bin/keyctl new shop)"
$ git -C run/shop log --oneline
b8ced34 Deploy to Kubernetes
795d181 Settings
c42cf52 Take the key out
970014c Sync the orders
b9a3f64 Start
$ grep -rn kl_ run/shop --exclude-dir=.git
run/shop/README.md:1:Put your key into KEY, for example kl_EXAMPLEKEY_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
$ bin/findkeys run/shop || echo "exit $?"
JDUQOFZVJB  blob 70a0d0eb28  in no branch, but still there
RE3RAMQVFV  blob e539b39754  sync.sh
19 objects, 2 keys, 1 that only look like one
exit 1
~~~

`grep` finds nothing but the example in the README. The scanner finds two keys, and it isn't fooled by the example, because the checksum is wrong. One key is in an old version of `sync.sh`. The other is in a commit that Bob has replaced with `--amend`. No branch shows it, and it's still on the disk. On a server, somebody who knows its name can often still ask for it.

## Break it

Bob had *three* keys. Where's the third?

<!-- run: cat run/shop/deploy/secret.yaml -->

~~~bash
cat run/shop/deploy/secret.yaml
~~~

~~~text
$ cat run/shop/deploy/secret.yaml
apiVersion: v1
kind: Secret
metadata: {name: sync}
data:
  key: a2xfTFozQ0JaVk9QVl9LR0dXTEtWR1M3WlNCT0dGUFBTWENRUldCT1NINElOSA==
~~~

It's in the last commit, in the open, in a file with the name "secret". Kubernetes wants its Secrets in base64. That isn't encryption, it's only another alphabet, but for the scanner it's enough to be blind. Let it look inside:

<!-- edit: internal/apikey/apikey.go -->
~~~go
	"encoding/base32"
~~~
~~~go
	"encoding/base32"
	"encoding/base64"
~~~

<!-- edit: internal/apikey/apikey.go -->
~~~go
// Find returns the IDs of all real keys in a text. What only looks like a key has the wrong last six letters.
func Find(text []byte) (ids []string, lookalikes int) {
~~~
~~~go
var wrapped = regexp.MustCompile(`[A-Za-z0-9+/]{40,}`)

// Find returns the IDs of all real keys in a text, also in what's packed in base64, up to three times.
// What only looks like a key has the wrong last six letters.
func Find(text []byte) (ids []string, lookalikes int) { return find(text, 3) }

func find(text []byte, deep int) (ids []string, lookalikes int) {
~~~

<!-- edit: internal/apikey/apikey.go -->
~~~go
	}
	return ids, lookalikes
~~~
~~~go
	}
	if deep == 0 {
		return ids, lookalikes
	}
	for _, w := range wrapped.FindAll(text, -1) {
		inside, err := base64.RawStdEncoding.DecodeString(string(w[:len(w)/4*4]))
		if len(w)%4 > 1 {
			inside, err = base64.RawStdEncoding.DecodeString(string(w))
		}
		if err == nil {
			more, not := find(inside, deep-1)
			ids, lookalikes = append(ids, more...), lookalikes+not
		}
	}
	return ids, lookalikes
~~~

<!-- edit: internal/apikey/apikey_test.go -->
~~~go
import (
~~~
~~~go
import (
	"encoding/base64"
~~~

<!-- edit: internal/apikey/apikey_test.go -->
~~~go
	}
}
~~~
~~~go
	}
}

func TestFindLooksInside(t *testing.T) {
	key, id := New()
	for before := range 5 { // a key can begin at any of base64's three places
		text := []byte(strings.Repeat(":", before) + key + strings.Repeat("!", before))
		for deep := 1; deep <= 3; deep++ {
			text = []byte(base64.StdEncoding.EncodeToString(text))
			if ids, _ := Find([]byte("key: " + string(text) + "\n")); len(ids) != 1 || ids[0] != id {
				t.Errorf("%d letters before it, packed %d times: %v", before, deep, ids)
			}
		}
	}
}
~~~

<!-- run: go vet ./... && go test -count=1 ./internal/apikey && go build -o bin/ ./cmd/findkeys && { bin/findkeys run/shop || echo "exit $?"; } -->

~~~bash
go vet ./... && go test -count=1 ./internal/apikey && go build -o bin/ ./cmd/findkeys
bin/findkeys run/shop || echo "exit $?"
~~~

~~~text
$ go vet ./... && go test -count=1 ./internal/apikey && go build -o bin/ ./cmd/findkeys
ok  	keys/internal/apikey	0.005s
$ bin/findkeys run/shop || echo "exit $?"
JDUQOFZVJB  blob 70a0d0eb28  in no branch, but still there
LZ3CBZVOPV  blob 727ade63fb  deploy/secret.yaml
RE3RAMQVFV  blob e539b39754  sync.sh
19 objects, 3 keys, 1 that only look like one
exit 1
~~~

It still can't look into a zip file, a picture of a screen, or a chat. **A scanner that finds nothing has proved nothing.** That's the reason why a key should have an end, even if nobody has ever seen it anywhere: these die after 90 days.

Now clean up Bob's repository, as he should have done it:

<!-- run: git -C run/shop reflog expire --expire=now --all && git -C run/shop gc --quiet --prune=now && { bin/findkeys run/shop || echo "exit $?"; } -->

~~~bash
git -C run/shop reflog expire --expire=now --all
git -C run/shop gc --quiet --prune=now
bin/findkeys run/shop || echo "exit $?"
~~~

~~~text
$ git -C run/shop reflog expire --expire=now --all
$ git -C run/shop gc --quiet --prune=now
$ bin/findkeys run/shop || echo "exit $?"
LZ3CBZVOPV  blob 727ade63fb  deploy/secret.yaml
RE3RAMQVFV  blob e539b39754  sync.sh
16 objects, 2 keys, 1 that only look like one
exit 1
~~~

One key less. The other two are part of the history, and you'd have to rewrite that. Is it worth it? If the keys are dead, hardly. And you'd never reach the copies on other people's laptops.

### On the day

1. **Revoke.** Now, before you've understood everything. The customer will be down for a few minutes. That's better.
2. **Prove it's dead,** at every copy.
3. **Look at the uses,** from the day it got out, and not from the day you noticed.
4. **Give the customer a new key,** over a way that isn't the one that leaked.
5. **Clean up,** and ask how it got there.

If you change a key *without* a leak, the order is different: first the new one, then wait until the old one isn't used any more, then revoke. The table of uses tells you when.

## Check it

1. Passwords need a slow hash with a salt. Why is a plain SHA-256 enough here?
2. In `find`, what goes wrong without `news`?
3. GitHub offers companies to look for their keys in all public repositories. What does your format need for that, and what does GitHub have to know about you?

<details><summary>Answers</summary>

1. A slow hash is there because people choose passwords that can be guessed. Nobody guesses 130 random bits, no matter how fast the hash is. And there are no two customers with the same key, so a salt has nothing to hide.
2. The API asks the database, and the key is still good. Before the answer is put into memory, the key is revoked, and the message arrives. There's nothing to forget yet. *Then* the old answer is put into memory, and it stays for 20 seconds. `news` notices that something has happened in between.
3. A pattern that nothing else has. That's `kl_`, the lengths, and the checksum. GitHub needs the pattern and an address where it can report a find. It doesn't need any key. And your end needs a check that the report really comes from GitHub, or else anybody could switch off your customers.

</details>

**Explain it:** Why do you revoke first, and clean up last? What's the difference between "revoked" and "dead", and how do you show it? Why is a checksum in a key useful, although it protects nothing?

**Read.** GitHub's post [*Behind GitHub's new authentication token formats*](https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/). It's the model for your keys. Find out why they use an underscore, and not a hyphen.
