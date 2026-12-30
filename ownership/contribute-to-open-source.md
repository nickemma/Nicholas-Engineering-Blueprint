# Contribute to open source

> Practice: Production ownership · Time: ~10 h for the practice, then a few evenings spread over weeks for your own contribution · Builds on: [Core 07](../2-core/07-distributed-systems-fundamentals/README.md) · **Optional:** no module needs it

## The problem

Everything you've built here is yours. You chose the design, you know every file, and nobody says no. At work, it's the other way round: a large codebase that others wrote, rules you didn't make, and a reviewer who has never heard of you.

Open source lets you practise exactly that before you're hired, and the result is public. It isn't about the number of merged pull requests. Somebody who corrected 40 typos has shown less than somebody who found out why one test fails once in 200 runs.

This page shows how to contribute to **any** project that isn't your own. For each step there's the general way first, and then the same step on [etcd](https://github.com/etcd-io/etcd), the database under Kubernetes. etcd fits because it's written in Go and stands on Raft, and you've built both. You can take another project for your own contribution.

To change something in the Blueprint itself, read [CONTRIBUTING.md](../CONTRIBUTING.md) instead.

## The mental model

~~~text
  you                                         the project
  ───                                         ───────────
  reproduce ──► find the cause ──► ask ─────► "yes, go ahead"         (or: somebody has it, or: we don't want it)
                                    │
  a test that fails ◄───────────────┘
  a small change, and the test passes ──────► checks run ──► review ──► questions
        ▲                                                                  │
        └──────────────────────────────────────────────────────────────────┘
                                              merged, or not
~~~

Your time is on the left side. The maintainers' time is on the right, and there's much less of it. Whatever you can do on the left, do there. That's the whole etiquette.

## Step 1: Choose a project

Take one that you use, in a language you can read, in the field you want to work in. Then check that it's alive, for two or three candidates side by side:

| Question | Where you see it |
|---|---|
| Was something merged this week, and not only by robots? | The list of closed pull requests |
| What happens to a pull request from a stranger? Does somebody answer, and after how long? | Open five by people who aren't members |
| Is there a guide for contributors? | `CONTRIBUTING.md`, or `.github/` |
| Can you build it and run its tests on your machine? | Try it, before you choose |

The last one decides most often. If you can't run the tests within an evening, take another project.

Two that fit each track. All of them were active when we looked on 2026-12-30:

| Track | Projects |
|---|---|
| Storage engines | [bbolt](https://github.com/etcd-io/bbolt) (Go), [RocksDB](https://github.com/facebook/rocksdb) (C++) |
| Cloud and network | [CoreDNS](https://github.com/coredns/coredns) (Go), [Cilium](https://github.com/cilium/cilium) (Go and eBPF) |
| Data infrastructure | [DataFusion](https://github.com/apache/datafusion), [Iceberg for Rust](https://github.com/apache/iceberg-rust) (both Rust) |
| AI infrastructure | [vLLM](https://github.com/vllm-project/vllm) (Python) |
| ML systems | [llama.cpp](https://github.com/ggml-org/llama.cpp) (C++), [Triton](https://github.com/triton-lang/triton) (C++ and Python) |
| Security | [SPIRE](https://github.com/spiffe/spire) (Go), [Falco](https://github.com/falcosecurity/falco) (C++) |

The small relatives of a large project are often a better way in than the large one: fewer people look for something to do there, and you can read all of the code.

## Step 2: Read its rules

Every project has its own, and nobody is happy to explain them to you in a review. Look for four things:

- **The licence.** Your change will be under it.
- **What you have to sign.** Some want a *sign-off*: the line `Signed-off-by: Name <email>`, which `git commit --signoff` adds. With it, you say that you wrote this or may pass it on ([the exact text](https://developercertificate.org/)). It puts your name and your address into a public history, for good, so decide first which address that should be. Others want a *contributor license agreement* that you sign once. If you're employed, look into your contract: your employer may own what you write.
- **How work is given out.** In some projects you ask in the issue and wait. In others you just send it.
- **AI.** See the next table. This changes quickly, so read it on the day you contribute.

| Read on 2026-12-30 | Signing | AI |
|---|---|---|
| etcd | Sign-off | Allowed. Say so in the pull request, and be able to explain every line. No AI as co-author or in the commit's last lines, no commit messages from AI, and you answer reviewers yourself ([the policy](https://github.com/kubernetes/community/blob/master/contributors/guide/contributing.md#ai-guidance) is Kubernetes') |
| Cilium | Sign-off, by a person only | Issues must be opened by a person. No AI in the commit's last lines |
| llama.cpp | Read its guide | Allowed, and here the commit must say `Assisted-by:` |
| RocksDB | A contributor license agreement | Read its guide |

Look at the last lines of a commit in etcd and in llama.cpp: what one project asks for, the other forbids.

**Our own advice is stricter than most of these rules.** Find the cause without AI. This is the one place where you can prove that you can, and the first question of a reviewer or an interviewer will be "how did you find it?".

## Step 3: Find your way in

You'll never know the whole codebase, and you don't need to. Build it, run it, break it, and then follow **one** operation from the outside to the disk.

~~~bash
git clone https://github.com/etcd-io/etcd.git
cd etcd
git checkout 3602ea922f973728ac75b9dfe866458bb1753002   # the end of July 2026: you'll need this one in step 4
make build
~~~

<!-- run: git init -q etcd && cd etcd && git remote add origin https://github.com/etcd-io/etcd.git && git fetch -q --depth 1 origin 3602ea922f973728ac75b9dfe866458bb1753002 && git checkout -q FETCH_HEAD && cd etcdctl && CGO_ENABLED=0 go build -o ../bin/etcdctl . && ../bin/etcdctl version -->

The first build took us about three minutes. The file `Procfile` has the commands for three members on your machine. Start each line in a terminal of its own (or all of them with [goreman](https://github.com/mattn/goreman)), and then:

~~~bash
export ETCDCTL_ENDPOINTS=127.0.0.1:2379,127.0.0.1:22379,127.0.0.1:32379
bin/etcdctl endpoint status -w table
bin/etcdctl put hello world
~~~

The table says who's the leader. Kill that one with `kill -9`, and write again until it works. We did it three times: after 1.6, 1.3 and 1.3 seconds, somebody else was the leader, and the `RAFT TERM` was one higher. You know why. It's what your own Raft did in [Core 07](../2-core/07-distributed-systems-fundamentals/lessons/02-elect-a-leader-with-a-quorum.md).

Now follow that `put` through the code. Open each place, and say what your own code does there:

| etcd | What happens | Yours |
|---|---|---|
| `server/etcdserver/v3_server.go`, `Put` and `processInternalRaftRequestOnce` | The request is given to Raft, and waits | `Propose` |
| `server/etcdserver/raft.go`, the loop in `start` | Entries go to the other members, and to the disk | [Lesson 03](../2-core/07-distributed-systems-fundamentals/lessons/03-replicate-and-repair-a-log.md) |
| `server/storage/wal/wal.go`, `Save` and `sync` | The entries are in the log, and `fdatasync` has returned | [Lesson 05](../2-core/07-distributed-systems-fundamentals/lessons/05-save-before-you-reply.md) and [06](../2-core/07-distributed-systems-fundamentals/lessons/06-persist-raft-state-in-the-rust-log.md) |
| `server/etcdserver/server.go`, `applyEntryNormal` | The entry is committed. It's applied, in order | [Lesson 04](../2-core/07-distributed-systems-fundamentals/lessons/04-decide-what-is-committed.md) |
| `server/storage/mvcc/kvstore_txn.go`, `put` | The new version of the key is in the store | |

**A question for you.** In `raft.go`, the leader *sends* the entries to the others before it has saved them itself. Your Raft saves before it replies. Is that a bug in etcd?

<details>
<summary>Answer</summary>

No. What must not happen is that somebody *counts* an entry as saved when it isn't. A follower still saves before it answers, and the leader counts itself only once its own disk is done. If the leader dies in between, the entry is on the others or it isn't, and nobody has been told that it's committed. The comment in the code points to the place in Raft's thesis, 10.2.1. Sending and saving at the same time saves the wait for one disk.

</details>

An hour like this is worth more than reading the `README` five times. And you'll stumble over things. While writing this page, we ran one of etcd's tools at this commit, `etcd-dump-logs`, and it crashed. Our find? No: it had already been [reported](https://github.com/etcd-io/etcd/issues/22983), with the exact line. **Search before you write.**

## Step 4: Practise on a bug that's already fixed

Your first bug shouldn't cost anybody else's time. So take one that was repaired long ago, go back to the commit before, and repair it yourself. You have the maintainers' answer to compare with, and nobody is waiting.

Ours is [issue 20773](https://github.com/etcd-io/etcd/issues/20773). **Read only the first post** for now, and don't open the pull request that's linked there. In a transaction, you can ask whether a key hangs on a certain lease:

~~~bash
printf 'lease("foo1") > "0"\n\nget foo1\n\nget foo2\n\n' > /tmp/txn.txt
bin/etcdctl txn < /tmp/txn.txt
~~~

<!-- run: cd etcd && printf 'lease("foo1") > "0"\n\nget foo1\n\nget foo2\n\n' > txn.txt && (./bin/etcdctl txn < txn.txt 2>&1 || true) | grep -x 'panic: bad value' -->

~~~text
panic: bad value

goroutine 1 [running]:
go.etcd.io/etcd/client/v3.mustInt64(...)
	go.etcd.io/etcd/client/v3/compare.go:175
go.etcd.io/etcd/client/v3.mustInt64orLeaseID(...)
	go.etcd.io/etcd/client/v3/compare.go:184
go.etcd.io/etcd/client/v3.Compare({0x1d49694bf960}, {0xd656d0?, 0x4?}, {0xb73c80, 0x1d4969569a40})
	go.etcd.io/etcd/client/v3/compare.go:88 +0x40e
go.etcd.io/etcd/etcdctl/v3/ctlv3/command.ParseCompare({0x1d4969354ab0, 0x13})
	go.etcd.io/etcd/etcdctl/v3/ctlv3/command/txn_command.go:224 +0x593
~~~

It crashes before it has talked to a server, so you don't need one. Now work as if nobody had ever solved it:

1. **Say the cause in two sentences,** without the words "somehow" and "probably". The stack above has all the places. What type does one side hand over, and what does the other side expect?
2. **Write the test first.** There's no `txn_command_test.go` yet. Look at how the tests beside it are written, and write yours in the same way. Run it, and see it fail *for this reason*.
3. **Repair it,** with as few lines as you can.
4. **Doubt your repair.** Before you go on, do this with the three members from step 3 running:

   ~~~bash
   bin/etcdctl lease grant 600                # prints the lease's ID
   bin/etcdctl put foo1 bar --lease=THAT_ID
   ~~~

   Then ask in a transaction whether `lease("foo1") = "THAT_ID"`. Does your version answer?

<details>
<summary>If step 4 fails</summary>

There's a repair that comes to mind first. It makes the example from the issue work, passes a test that was written from that example, and is wrong. Look closely at the ID that `lease grant` printed. We made the same mistake on purpose, and got this:

~~~text
Error: invalid txn compare request: lease("foo1") = "4146a2c4e12bfe05"
~~~

A test made only from the bug report shows that the bug report is satisfied. Take your examples from what the program really prints, too.

</details>

**Now compare.** This is the maintainers' own test. Let your repair run against it:

~~~bash
git fetch --depth 1 origin 097f74206fd080df4cde27f2394a87d93d394f53
git show FETCH_HEAD:etcdctl/ctlv3/command/txn_command_test.go > etcdctl/ctlv3/command/upstream_txn_test.go
cd etcdctl && go test ./ctlv3/command/ -run TestParseCompare
~~~

If yours is called `TestParseCompare` as well, rename one of them.

<!-- run: cd etcd && git fetch -q --depth 1 origin 097f74206fd080df4cde27f2394a87d93d394f53 && t=etcdctl/ctlv3/command/upstream_txn_test.go && git show FETCH_HEAD:etcdctl/ctlv3/command/txn_command_test.go > $t && cd etcdctl && (go test ./ctlv3/command/ -run TestParseCompare 2>&1 || true) | grep 'panic: bad value' && cd .. && rm $t && git checkout -q FETCH_HEAD && cd etcdctl && go test ./ctlv3/command/ -run TestParseCompare -->

Only then read [the pull request](https://github.com/etcd-io/etcd/pull/21422) and the rest of the issue. The change itself is small. What happened around it is the real lesson:

| When | What happened | What you take from it |
|---|---|---|
| October 2025 | The report: one command, the full output, the version, what was expected | That's what a good issue looks like |
| December | Somebody writes "I can try to work on this", and nothing follows | A claim isn't a lock. After some weeks of silence, ask politely |
| March 2026 | Somebody else sends the repair, with a test | It said clearly that the issue had stalled |
| May | First answer from a reviewer: please rebase | Two months of silence are normal, and don't mean "no" |
| July | The review asks: is there a document that says which form the ID has? | Reviewers ask for *proof*, not for opinions. Have the link ready |
| July | Merged, with one more improvement that a maintainer asked for | Do small extra wishes at once |
| October | A third person brings the repair to the older versions | Backports are real work that few people think of |

## Step 5: Find something real

Look at the labels first. In etcd that's `good first issue`, `help wanted`, and `type/flake` for tests that fail now and then:

~~~bash
gh issue list -R etcd-io/etcd --label "good first issue" --search "no:assignee"
gh issue list -R etcd-io/etcd --label "type/flake" --search "no:assignee"
~~~

**"No assignee" doesn't mean "free".** In December 2026 we went through 69 unassigned issues in etcd and three of its smaller relatives. Only 6 had neither a pull request nor a comment from somebody who wanted to do it. So for each one: read all comments, and look for linked pull requests.

If the easy ones are gone, there are better ways than waiting:

- **A test that fails now and then.** Fewer people want these, and they're the best practice there is: you need patience, and what you learned about races. Build the test once and run it a thousand times. etcd's guide shows how, with [`stress`](https://pkg.go.dev/golang.org/x/tools/cmd/stress).
- **Something you met yourself,** on the way through step 3. An error message that says nothing, or a page that's no longer true. You already know how to reproduce it.
- **Somebody else's report without a reproduction.** Find the exact steps, the version in which it began (`git bisect`), and the cause. Post that. It's a full contribution, even if somebody else writes the change.

Before you begin, write one comment: what you've reproduced, what you think the cause is, and that you'd like to send a repair. Then wait for an answer, if the project's guide says so.

## Step 6: Send it

1. **One change.** Nothing that you happened to see beside it, and no reformatting. If the description needs the word "also", it's two pull requests.
2. **A test** that fails without the change. Check that it does: take the change away and run it.
3. **The project's own checks,** before you push. In etcd: `make verify` and `make test-unit`.
4. **A commit message in the project's style.** etcd wants the package first, then what changes: `etcdctl: fix lease ID parsing in txn comparison`. Below it, why. Then the sign-off.
5. **A description that saves the reviewer work:** what's wrong, how to see it, why this is the cause, how you tested it, and a link to the issue. If you used AI, say for what, in the way the project wants.

## Step 7: The review

- **Checks may not start by themselves.** In etcd, a member first has to say that your change is harmless (`/ok-to-test`). That's normal for a stranger.
- **A red check isn't always yours.** Read the log. If it's a test that has nothing to do with your change, look for its issue, and name it in a comment.
- **Answer every question,** also with "you're right, changed". If you disagree, bring a reason that can be checked: a test, a measurement, a line in the documentation.
- **Silence.** After about two weeks, one friendly comment: "Is there something I can do to move this on?" Not more often.
- **"No" is a normal answer.** The change doesn't fit, or somebody has a better one. Say thank you, and ask what they'd rather see. You keep what you've learned, and the thread stays public: how you take a "no" is something an employer can read, too.

## Done when

- [ ] Your own test for the practice bug fails before your repair and passes after it, and the maintainers' test passes, too.
- [ ] You can explain the cause to somebody without looking at the code.
- [ ] You have **one real contribution**: a pull request whose review you've answered, or a reproduction that a maintainer has confirmed.

It doesn't say "merged". That isn't in your hands.

For your CV, write what you did, and link to it: "Found why etcd's *X* test failed once in 200 runs: a race between *Y* and *Z*. Repair under review." Don't call yourself a contributor to a project because of one corrected word.

## If it goes wrong

| What you see | What to do |
|---|---|
| `make build` fails on a Mac or on ARM | etcd supports development only on Linux with an x86 processor. Use a virtual machine, a Codespace, or another project |
| You can't reproduce the bug | Say so in the issue, with your version and your exact steps. That's useful, too |
| Somebody sends a repair while you're still working on yours | Review theirs. You know the problem better than anybody else right now |
| Your pull request has conflicts after some weeks | `git fetch`, then rebase onto `main`, run the tests again, and push with `--force-with-lease` |
| A reviewer is unfriendly | Answer the technical part only. If it's more than a bad day, the code of conduct names somebody to write to, and there are other projects |

## Check yourself

1. A project has 40,000 stars. What tells you more about whether your pull request will be read?
2. Your test passes with your repair. Why is that not enough, and which run is missing?
3. You find an issue without an assignee, and the label `good first issue`. Which two things do you look at before you begin?
4. An AI found the cause and wrote the change, and you've checked that the tests pass. The project allows AI. What's still missing?

<details>
<summary>Answers</summary>

1. How it treats pull requests from strangers this month: whether somebody answers, and after how long.
2. The run *without* the repair. A test that never fails proves nothing.
3. The comments, for somebody who's on it, and the linked pull requests.
4. That you understand it. A reviewer will ask why this is the cause and not a symptom, and what else the change touches. If you can't answer yourself, you've handed your own work to the reviewer. You also have to say that you used AI.

</details>
