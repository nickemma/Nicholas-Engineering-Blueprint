# 02 Think like an attacker

## The problem

You built this service, and you know how it's meant to be used. That's exactly why you don't see its holes. You think of the reader who reads and the writer who writes. An attacker thinks: what if I ask 10,000 times? What if I say that I'm somebody else? What if I delete something that nobody thought of as important?

You can learn to think like that. It's less a talent than a habit, and there's a checklist for it.

## The mental model

- **A threat is a story.** Somebody does something, and gets something. "SQL injection" is a word. "A caller puts SQL into the job's name and reads all customers' jobs" is a threat. If you can't tell the story, you don't have one yet.
- **STRIDE** asks six questions at each border. You know them from [Shipping safely](../../../../2-core/08-shipping-safely/lessons/02-model-the-trust-boundary.md):

| | Question | What's broken |
|---|---|---|
| **S**poofing | Can somebody pretend to be somebody else? | Who is it? |
| **T**ampering | Can somebody change something on its way, or where it lies? | Is it still the same? |
| **R**epudiation | Can somebody do something, and nobody can prove it later? | Who did it? |
| **I**nformation disclosure | Can somebody read what isn't for them? | Who may know it? |
| **D**enial of service | Can somebody stop it from working for others? | Does it work? |
| **E**levation of privilege | Can somebody do more than they may? | Who may do it? |

- **"Nothing" is an answer, but not silence.** For each question at each border, write either a story or a reason why there's none. Six borders times six questions are 36 answers. The boring ones are where people stop looking.
- **A story is a guess until you've tried it.** Then it's a fact.

## The pattern

Go to each border. Ask all six questions. Tell a story, or give a reason. Then try the stories on the real system.

## Build it

### Step 1. Make the tool ask

A flow gets a place for reasons, and the model gets threats:

<!-- edit: internal/threats/model.go -->
~~~go
	Facts   []string          `json:"facts,omitempty"`   // where the code does this
~~~
~~~go
	Facts   []string          `json:"facts,omitempty"`   // where the code does this
	Nothing map[string]string `json:"nothing,omitempty"` // STRIDE letter -> why it can't happen here
}

// Threat is one thing that can go wrong.
type Threat struct {
	ID         string   `json:"id"`
	Flow       string   `json:"flow"`
	Letter     string   `json:"letter"`
	Story      string   `json:"story"` // who does what, and what do they get
~~~

<!-- edit: internal/threats/model.go -->
~~~go
	Flows    []Flow    `json:"flows"`
}

func Load(path string) (Model, error) {
~~~
~~~go
	Flows    []Flow    `json:"flows"`
	Threats  []Threat  `json:"threats"`
}

const Letters = "STRIDE"

func Load(path string) (Model, error) {
~~~

<!-- edit: internal/threats/model.go -->
~~~go
}

// Diagram draws the model for a page that understands Mermaid.
~~~
~~~go
}

// Gaps lists what's missing in the model itself.
func (m Model) Gaps() []string {
	var found []string
	say := func(format string, args ...any) { found = append(found, fmt.Sprintf(format, args...)) }
	flows, ids := map[string]Flow{}, map[string]bool{}
	for _, flow := range m.Flows {
		if flows[flow.ID].ID != "" {
			say("%s: there are two flows with this name", flow.ID)
		}
		flows[flow.ID] = flow
		for _, end := range []string{flow.From, flow.To} {
			if m.zone(end) == "" {
				say("%s: there's no element %q with a zone", flow.ID, end)
			}
		}
	}
	covered := map[string]bool{}
	for _, threat := range m.Threats {
		covered[threat.Flow+threat.Letter] = true
		if ids[threat.ID] || threat.ID == "" {
			say("%q: a threat needs a name of its own", threat.ID)
		}
		ids[threat.ID] = true
		if flows[threat.Flow].ID == "" {
			say("%s: there's no flow %q", threat.ID, threat.Flow)
		}
		if len(threat.Letter) != 1 || !strings.Contains(Letters, threat.Letter) {
			say("%s: %q isn't a letter of STRIDE", threat.ID, threat.Letter)
		}
	}
	for _, flow := range m.Flows {
		if !m.Crosses(flow) {
			continue
		}
		for _, letter := range strings.Split(Letters, "") {
			why, nothing := flow.Nothing[letter]
			switch {
			case nothing && strings.TrimSpace(why) == "":
				say("%s: %s can't happen? Say why", flow.ID, letter)
			case nothing == covered[flow.ID+letter]:
				say("%s: %s needs either a threat or a reason why there's none", flow.ID, letter)
			}
		}
	}
	return found
}

// Diagram draws the model for a page that understands Mermaid.
~~~

<!-- edit: cmd/threats/main.go -->
~~~go
		found := model.Drift(facts)
~~~
~~~go
		found := append(model.Drift(facts), model.Gaps()...)
~~~

<!-- edit: cmd/threats/main.go -->
~~~go
		fmt.Printf("%d flows, %d facts: the model and the code agree\n", len(model.Flows), len(facts))
~~~
~~~go
		fmt.Printf("%d flows, %d threats, %d facts: the model and the code agree\n", len(model.Flows), len(model.Threats), len(facts))
~~~

<!-- run: go run ./cmd/threats check 2>&1 | head -4 || true && go run ./cmd/threats check 2>&1 | grep still -->

~~~bash
go run ./cmd/threats check 2>&1 | head -4 || true
go run ./cmd/threats check 2>&1 | grep still
~~~

~~~text
$ go run ./cmd/threats check 2>&1 | head -4 || true
F1: S needs either a threat or a reason why there's none
F1: T needs either a threat or a reason why there's none
F1: R needs either a threat or a reason why there's none
F1: I needs either a threat or a reason why there's none
$ go run ./cmd/threats check 2>&1 | grep still
still to do: 36
~~~

36 questions, and no answer yet.

### Step 2. Answer them

**Don't scroll down yet.** This is the exercise of this module, and there's no other way to learn it. Take an hour and a sheet of paper with six columns. For each flow, write a story for each letter, or a reason. Use names and verbs: *who* does *what*, and *gets* what. If you're stuck, ask what you'd do if you were angry at the company, if you wanted money, or if you worked there.

Then compare with ours. Take the stories that you didn't have, and keep yours that we don't have:

<!-- file: threats/model.json -->
~~~json
{
  "elements": [
    {"name": "client program", "kind": "process", "zone": "outside"},
    {"name": "issuer", "kind": "process", "zone": "server"},
    {"name": "jobs API", "kind": "process", "zone": "server"},
    {"name": "PostgreSQL", "kind": "store", "zone": "data"},
    {"name": "Redis", "kind": "store", "zone": "data"},
    {"name": "operator", "kind": "person", "zone": "operations"},
    {"name": "log", "kind": "store", "zone": "operations"}
  ],
  "flows": [
    {"id": "F1", "from": "client program", "to": "issuer", "carries": "client ID and secret; back comes a token",
      "facts": ["route POST /token", "route GET /jwks.json"],
      "nothing": {
        "T": "The secret and the token stay on this machine: the server only listens on 127.0.0.1. Decide again before it listens anywhere else.",
        "E": "The role comes from the operator's file. A request has no field for it."
      }},
    {"id": "F2", "from": "client program", "to": "jobs API", "carries": "token, job ID, job",
      "facts": ["route GET /jobs/{id}", "route POST /jobs", "listens tcp"]},
    {"id": "F3", "from": "jobs API", "to": "PostgreSQL", "carries": "tenant, job",
      "facts": ["dials postgres", "env TENANT_DB_URL", "grant INSERT on tenant_lab.jobs to tenant_api", "grant SELECT on tenant_lab.jobs to tenant_api", "grant USAGE on SCHEMA tenant_lab to tenant_api"],
      "nothing": {
        "T": "tenant_api has no UPDATE and no DELETE. A job can't be changed after it's written."
      }},
    {"id": "F4", "from": "jobs API", "to": "Redis", "carries": "tenant's budget",
      "facts": ["dials redis", "env TENANT_REDIS_URL", "env TENANT_QUOTA_MODE"],
      "nothing": {
        "R": "Budgets aren't evidence for anything. They're gone after a few seconds.",
        "I": "There's a number for each customer in there, and nothing that they wrote."
      }},
    {"id": "F5", "from": "operator", "to": "issuer", "carries": "client secrets, addresses, passwords",
      "facts": ["env TENANT_CREDENTIALS_FILE", "env TENANT_LAB_ADDR"],
      "nothing": {
        "S": "Whoever can start the server on this machine is the operator. There's nobody else to pretend to be.",
        "D": "A broken file stops the server at its start, before anybody uses it.",
        "E": "The operator already has all rights that the server can give."
      }},
    {"id": "F6", "from": "jobs API", "to": "log", "carries": "errors",
      "nothing": {
        "S": "Only the server writes to its own output.",
        "R": "The log is the evidence. Who protects it from the operator is a question for the audit log in the storage track.",
        "E": "Nothing reads the log and acts on it."
      }}
  ],
  "threats": [
    {"id": "T1", "flow": "F1", "letter": "S", "story": "Somebody guesses a client's secret and gets its tokens"},
    {"id": "T2", "flow": "F1", "letter": "R", "story": "Somebody tries secrets all night, and in the morning nobody knows"},
    {"id": "T3", "flow": "F1", "letter": "I", "story": "An attacker tells a wrong ID from a wrong secret"},
    {"id": "T4", "flow": "F1", "letter": "D", "story": "A flood of wrong secrets keeps the issuer busy"},
    {"id": "T5", "flow": "F2", "letter": "S", "story": "Somebody forges a token, or uses an old one"},
    {"id": "T6", "flow": "F2", "letter": "S", "story": "Somebody steals a token and uses it until it ends"},
    {"id": "T7", "flow": "F2", "letter": "T", "story": "A request names another customer in its body"},
    {"id": "T8", "flow": "F2", "letter": "R", "story": "A writer creates a job and says that it was somebody else"},
    {"id": "T9", "flow": "F2", "letter": "I", "story": "One customer reads another one's job"},
    {"id": "T10", "flow": "F2", "letter": "D", "story": "One customer sends so much that the others wait"},
    {"id": "T11", "flow": "F2", "letter": "D", "story": "One user takes the whole budget of their own company"},
    {"id": "T12", "flow": "F2", "letter": "E", "story": "A reader creates jobs"},
    {"id": "T13", "flow": "F3", "letter": "S", "story": "Another program on this machine logs in as tenant_api"},
    {"id": "T14", "flow": "F3", "letter": "R", "story": "Somebody with the database password writes jobs under any name"},
    {"id": "T15", "flow": "F3", "letter": "I", "story": "A forgotten WHERE shows one customer's rows to another"},
    {"id": "T16", "flow": "F3", "letter": "D", "story": "Slow questions use up all connections"},
    {"id": "T17", "flow": "F3", "letter": "E", "story": "A hole in the API becomes a hole in the whole database"},
    {"id": "T18", "flow": "F4", "letter": "S", "story": "Another program talks to Redis as if it were the API"},
    {"id": "T19", "flow": "F4", "letter": "T", "story": "Somebody deletes a budget and starts again"},
    {"id": "T20", "flow": "F4", "letter": "D", "story": "Redis hangs, and all requests wait for it"},
    {"id": "T21", "flow": "F4", "letter": "E", "story": "Whoever has the Redis password can run scripts in there"},
    {"id": "T22", "flow": "F5", "letter": "T", "story": "Somebody changes the clients file and becomes a writer"},
    {"id": "T23", "flow": "F5", "letter": "R", "story": "An operator adds a client, and nobody knows who it was"},
    {"id": "T24", "flow": "F5", "letter": "I", "story": "The secrets show up in a process list, a backup or a repository"},
    {"id": "T25", "flow": "F6", "letter": "T", "story": "A caller writes a false line into the log"},
    {"id": "T26", "flow": "F6", "letter": "I", "story": "A secret or a token ends up in the log"},
    {"id": "T27", "flow": "F6", "letter": "D", "story": "A flood of refused requests fills the disk with lines"}
  ]
}
~~~

<!-- run: go run ./cmd/threats check -->

~~~bash
go run ./cmd/threats check
~~~

~~~text
$ go run ./cmd/threats check
6 flows, 27 threats, 15 facts: the model and the code agree
~~~

Read a few of the reasons under `nothing`, and try to prove one of them wrong. "A job can't be changed after it's written" is only true as long as nobody adds a `GRANT UPDATE`. If somebody does, lesson 01's list of facts will notice. That's how the two halves help each other.

### Step 3. Try them

These five need no special tools. A few lines of Python will do:

<!-- file: ops/attack.py -->
~~~python
"""Attacks the lab in five ways, and says what happened. Only ever run this against your own lab.

usage: . ./.lab.env; python3 ops/attack.py
"""
import base64
import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

ADDRESS = os.environ["TENANT_LAB_ADDR"]
if not ADDRESS.startswith("127.0.0.1:"):
    sys.exit("only on this machine")
CLIENTS = json.load(open(os.environ["TENANT_CREDENTIALS_FILE"]))


def ask(method, path, header="", body=None):
    request = urllib.request.Request(f"http://{ADDRESS}{path}", method=method, data=body, headers={"Authorization": header})
    try:
        with urllib.request.urlopen(request, timeout=5) as answer:
            return answer.status, answer.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()


def basic(name, secret):
    return "Basic " + base64.b64encode(f"{name}:{secret}".encode()).decode()


def token(name):
    status, body = ask("POST", "/token", basic(name, CLIENTS[name]["secret"]))
    return "Bearer " + json.loads(body)["access_token"] if status == 200 else sys.exit(f"no token for {name}: {status} {body}")


def flood(what, *request):
    """800 requests from eight threads, as fast as they can."""
    counts, start = {}, time.monotonic()

    def work():
        for _ in range(100):
            status, _ = ask(*request)
            counts[status] = counts.get(status, 0) + 1

    threads = [threading.Thread(target=work) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    print(f"{what}: {', '.join(f'{n} times {status}' for status, n in sorted(counts.items()))}, in {time.monotonic() - start:.1f} s")


def docker(*words):
    return subprocess.run(["docker", "exec", *words], capture_output=True, text=True).stdout.strip()


reader, writer = token("acme-view"), token("acme-write")
new = b'{"id": "nightly", "name": "Nightly report"}'

for _ in range(5):
    ask("GET", "/jobs/shared", reader)
print("1. a reader has used up the budget. The writer of the same company gets", ask("POST", "/jobs", writer, new)[0])
print("2. delete the budget in Redis:", docker("security-redis", "redis-cli", "DEL", "switchyard:tenant-quota:v1:acme") or "no answer",
      "| now the writer gets", ask("POST", "/jobs", writer, new)[0])
time.sleep(1.5)
ask("POST", "/jobs", writer, new)  # once more, in case that it was refused above
print("3. who created this job?", docker("security-pg", "psql", "-U", "postgres", "-d", "tenancy", "-Atc", "SELECT * FROM tenant_lab.jobs WHERE id = 'nightly'") or "it isn't there")
flood("4. guess a secret 800 times", "POST", "/token", basic("acme-write", "guess"))
flood("5. forge a token 800 times", "GET", "/jobs/shared", reader[:-6] + "AAAAAA")
~~~

<!-- run: . ./.lab.env && mkdir -p bin && go build -o bin/tenant-lab ./cmd/tenant-lab && { (bin/tenant-lab 2> bin/server.log & echo $! > bin/pid); sleep 1; } && python3 ops/attack.py && kill $(cat bin/pid) && echo "lines in the server's log: $(wc -l < bin/server.log)" -->

~~~bash
. ./.lab.env
mkdir -p bin && go build -o bin/tenant-lab ./cmd/tenant-lab
(bin/tenant-lab 2> bin/server.log & echo $! > bin/pid); sleep 1
python3 ops/attack.py
kill $(cat bin/pid)
echo "lines in the server's log: $(wc -l < bin/server.log)"
~~~

~~~text
$ . ./.lab.env
$ mkdir -p bin && go build -o bin/tenant-lab ./cmd/tenant-lab
$ (bin/tenant-lab 2> bin/server.log & echo $! > bin/pid); sleep 1
$ python3 ops/attack.py
1. a reader has used up the budget. The writer of the same company gets 429
2. delete the budget in Redis: 1 | now the writer gets 201
3. who created this job? acme|nightly|Nightly report
4. guess a secret 800 times: 800 times 401, in 1.4 s
5. forge a token 800 times: 800 times 401, in 1.4 s
$ kill $(cat bin/pid)
$ echo "lines in the server's log: $(wc -l < bin/server.log)"
lines in the server's log: 1
~~~

Go through it slowly:

1. **One reader stops a colleague's work.** The budget belongs to the whole company. That's T11.
2. **Redis has no password.** Everybody who can reach it sets everybody's budget. That's T19. Nobody thought of the budget as something worth protecting, because "it's only a counter".
3. **Nobody knows who created the job.** There's a customer, an ID and a name. If a writer says "that wasn't me", you can't prove anything. That's T8.
4. **and 5. Guess and forge as often as you like.** All of them are refused, which is right. But nothing slows the attacker down, and each guess costs *you* work. The limit from the Tenancy unit is only asked after the token was fine. That's T1 and T4.

And the last line is the worst: one line, from the start of the server. 1,600 attacks, and the log knows nothing. If it had happened tonight, you'd never have found out. That's T2.

Our service passes all of its tests. None of these is a bug in the usual sense. Each part does what its lesson said. They're things that nobody had *asked*.

## Break it

Your own thinking has holes, too. Take three threats out of the model, as if you'd forgotten them:

<!-- run: cp threats/model.json /tmp/model.json && sed -i -E '/"id": "(T2|T8|T12)"/d' threats/model.json && { go run ./cmd/threats check || true; } && cp /tmp/model.json threats/model.json -->

~~~bash
cp threats/model.json /tmp/model.json
sed -i -E '/"id": "(T2|T8|T12)"/d' threats/model.json
go run ./cmd/threats check || true
cp /tmp/model.json threats/model.json
~~~

~~~text
$ cp threats/model.json /tmp/model.json
$ sed -i -E '/"id": "(T2|T8|T12)"/d' threats/model.json
$ go run ./cmd/threats check || true
F1: R needs either a threat or a reason why there's none
F2: R needs either a threat or a reason why there's none
F2: E needs either a threat or a reason why there's none
still to do: 3
exit status 1
$ cp /tmp/model.json threats/model.json
~~~

It noticed all three. Now take out only T11. Nothing is said, because T10 has the same flow and the same letter. The tool makes sure that you've asked each question once. It can't know whether you've found *all* the answers. No tool can.

## Check it

Write two threats of your own into the model that aren't in ours. If none comes to your mind, try these: What does somebody learn who reads the answers `403` and `404` carefully? What happens to a client's tokens when the client is deleted from `clients.json`? What if the server's clock is wrong?

**Explain it:** What makes a story a threat? Why do we write a reason for "nothing"? Which of the five attacks isn't stopped by any password or key? Why did all tests pass, although the attacks worked? What can the tool prove about your list, and what can't it?

**Read.** Loren Kohnfelder and Praerit Garg, [*The Threats to Our Products*](https://adam.shostack.org/microsoft/The-Threats-To-Our-Products.docx) (1999), the paper that STRIDE comes from. What did they call a threat then?

You have 27 stories, and not enough time for all of them. [Lesson 03](03-decide-what-to-do.md) is about choosing.
