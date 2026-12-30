# Contributing

Thank you for wanting to make the Blueprint better. You don't need to have finished it. Somebody who got stuck yesterday often sees what the author can't.

| You want to… | Start here |
|---|---|
| Ask something, or show what you built | [Discussions](https://github.com/nickemma/Nicholas-Engineering-Blueprint/discussions) |
| Report a step that fails, or a sentence that's wrong | [An issue](https://github.com/nickemma/Nicholas-Engineering-Blueprint/issues/new/choose) |
| Fix a mistake | A pull request, straight away |
| Add a lesson, a failure lab or a gate | An issue first, so that you don't build something that can't be merged |
| Report a security hole | [SECURITY.md](SECURITY.md), and not an issue |
| Find something small to begin with | [Good first issues](https://github.com/nickemma/Nicholas-Engineering-Blueprint/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) |

## How the lessons are tested

There's no folder with the finished code. The code lives in the lessons, and nowhere else. `scripts/replay_lessons.py` reads a module the way a learner does: it creates each file, makes each edit, and runs each command, in an empty directory. If a command fails, the lesson is broken.

It finds its way by comments that you don't see on the rendered page:

~~~~markdown
<!-- file: cmd/hello/main.go -->
~~~go
package main
~~~

<!-- run: go vet ./... -->

~~~bash
go vet ./...
~~~
~~~~

`file` creates a file. `edit` is followed by two blocks: the text to find, which must be there exactly once, and the text to put in its place. `append` adds to the end of a file. `run` has to succeed. The top of [the script](scripts/replay_lessons.py) explains all of them.

So if you change code in a lesson, replay its module:

~~~bash
python3 scripts/replay_lessons.py 2-core/01-go-runtime-and-reliable-services
python3 scripts/check_links.py
~~~

The first one needs whatever the module needs. Its README says what that is.

In a pull request, CI replays only the lessons that your change could break ([changed_guides.py](scripts/changed_guides.py) finds them), and checks every link. After the merge, it replays all of them.

## Rules for lessons

- **Never paste a solution.** Code that a lesson teaches is in the lesson. Exercises and gates describe what must be true at the end, and not how to get there. A pull request with an answer to an exercise can't be merged, even if it's a good one.
- **Show outputs that you've really seen.** Run the command and copy what it says. If the number depends on the computer, say which one it was.
- **Break it on purpose.** A lesson isn't finished until the reader has seen the thing fail, and knows how to notice it.
- **Write for somebody who reads English as a second language.** Short sentences, common words, and each new word explained where it first appears.
- **Don't trust luck.** A check that sleeps for 100 ms and hopes will fail on a slow computer. Wait for the thing itself, and set an end to the waiting.

## A gate

A gate checks what a learner built, without knowing how they built it. A good one:

1. uses only what the module's page promises: a command, a port, a file format;
2. breaks something: it kills a process, cuts a connection, fills a disk;
3. says in one line what's wrong, with the numbers it saw;
4. plants mistakes and checks that they're caught. A gate that can't fail proves nothing;
5. cleans up after itself, also when it fails.

[Core 01's gate](2-core/01-go-runtime-and-reliable-services/gate/README.md) is a good one to read first.

## A simulation for the site

The logic is plain TypeScript in `site/src/sim/`, with a test in `site/tests/`. The part you see is in `site/src/islands/`, and the page in `site/src/pages/labs/`. Each one says what it leaves out. A simulation that hides its simplifications teaches something false.

~~~bash
cd site
npm ci
npm test
npm run check
npm run build
npm run check:links
npm run check:content
~~~

## The pull request

- One thing per pull request.
- Say what you ran, and what it said. The template asks for it.
- CI replays every module, which takes about an hour. If a part fails that you didn't touch, say so in the pull request, and don't try to fix it there.
- If you used an AI assistant, that's fine. You're still the author: you've run it, you understand it, and you can explain it in the review.

By opening a pull request you agree that your contribution is licensed like the rest, under the [Apache License 2.0](LICENSE).

Everybody here follows the [code of conduct](CODE_OF_CONDUCT.md).
