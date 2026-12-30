# Gate · A help desk

The agents have a wish: they want to write notes to each other, on a ticket. "This is the third printer he has broken." You can guess what must never happen.

**First, build the notes.**

| Request | What it does |
|---|---|
| `POST /api/tickets/{id}/comments` with `{"body": "…", "internal": true}` | An agent writes a note. Without `internal`, or with `false`, it's an answer, as before |
| `GET /api/tickets/{id}` | Every comment has `"internal": true` or `false`. Agents see all of them |
| `GET /api/tickets` | For agents, notes count as comments, and a search finds their words |

And this is what must hold:

- **A customer can't tell that a note exists.** Everything that Ada can ask for stays the same, letter by letter, however many notes the agents write. Think about what "everything" is: also the counts, the order of a list, the version, the pages, and a search for `printer -zebra`.
- **403** for a customer who wants to write a note on their own ticket, and **404** on somebody else's.
- **It's nobody's turn.** A note doesn't change the state of a ticket, nor when it was last changed.
- **A note never becomes an answer.** If the same key comes again with `internal` changed, that's a 409.
- **A page still costs what it did.** Your test from lesson 06 will have an opinion on that.

There's one small thing that Ada could notice: the numbers of the comments have gaps. But they've always had them, because everybody's comments share one counter.

Put a tick box for agents on the page, too, and show them clearly what's a note. The gate can't see your page. Somebody who takes a note for an answer, or an answer for a note, is the most expensive mistake of all.

**Second, find the gaps in your tests.** The gate makes sixteen mistakes in copies of your lab, one at a time, and runs your tests. The lessons' tests miss six of them. For each one that's missed, write the test.

Port 8090 has to be free, so stop your own server. The gate starts a PostgreSQL of its own. From your lab directory:

~~~bash
bash "$blueprint/2-core/deep-dives/a-help-desk/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. It works in copies, and takes about five minutes.

| Check | Passing result |
|---|---|
| Your lab | The migrations work on an empty database, all tests pass, and none is skipped |
| The notes | Ada sees no difference after 120 notes. The agents see and find all of them |
| The rest | Strangers, stale versions and other sites are still refused, and a page asks two or three questions |
| Sixteen mistakes | Your tests notice each one |

You may change how things work inside. What has to stay are the lines that the gate changes. If it can't find one, it says which.
