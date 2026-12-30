# Gate · Identity and access

Three jobs are left, and no lesson has shown them to you.

**First, close the hole from lesson 01.** Whoever starts the worker decides where `DB_ADDRESS` points, and the worker shows its login there. From now on, the broker sends the address together with the login. The worker believes nobody else, and no variable in its environment changes that.

**Second, a glass to break.** One night the invoices are wrong, billing doesn't run, and Ada has to look into the database herself. She has no right to do that, and she shouldn't have one. So she asks for it, somebody else agrees, and after a while it ends by itself. Build it into the door. In job advertisements, this is called **privileged access management**, or PAM:

| Request | What it does |
|---|---|
| `POST /glass?role=can_bill&why=…` | Ada asks. The body is her passkey's answer for `break the glass: can_bill`. 201 and `{"id": "…"}` |
| `POST /glass/approve?id=ID` | Bob agrees. The body is his passkey's answer for `approve ID` |
| `POST /glass/open?id=ID` | Ada gets a login: `address` (as `host:port/database`), `user` and `password`. Once |
| `POST /glass/close?id=ID` | Ada or Bob ends it early |
| `GET /glass` | Everybody who's logged in sees all requests: `id`, `who`, `role`, `why`, `approvedBy`. Never a password |

And this is what must hold:

- **Two people.** Ada can't agree with herself, and not with her second device either. A signature for one request is worth nothing for another.
- **400** for a role other than `can_work` and `can_bill`, and for a reason with fewer than ten characters. Spaces aren't a reason.
- **401** without a session. **403** for the wrong person or a missing signature. **409** for opening before somebody has agreed.
- **It ends.** After `GLASS_LIFE` (from the environment, 15 minutes if it's not set), the login is dead, together with its open sessions, even if nobody does anything. You have two seconds for that. `close` does it at once.
- **410** for a request that was used or closed, and for opening or agreeing later than `GLASS_LIFE` after it was asked.

The gate calls `open`, `invite` and `handler` as they are in lesson 06, and nothing else inside your door. So `open` has to start all that's needed. The database is in `BROKER_DB_URL`.

**Third, find the gaps in your tests.** The gate makes fourteen mistakes in copies of your lab, one at a time, and runs your tests. The lessons' tests miss half of them. For each one that's missed, write the test.

The lab's database has to run (`ops/lab.sh start && ops/keys.sh`). Then, from your lab directory:

~~~bash
bash "$blueprint/3-tracks/security/03-identity-and-access/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate works in a copy, talks only to programs on `127.0.0.1`, and takes about half a minute. It uses port 9200, so stop your own broker first.

| Check | Passing result |
|---|---|
| Your lab | All tests pass, none is skipped, and `never.txt` and `never-ways.txt` hold |
| The address | The worker does its work, and a false address in its environment gets no visitor |
| The glass | It withstands two dozen wrong requests, twenty openings at once, and an evening on which nobody closes anything |
| Fourteen mistakes | Your tests notice each one, and all of them compile |

You may change how things work inside. What has to stay are the lines that the gate changes. If it can't find one, it says which.

The cluster from lesson 04 has its own check: `ops/cluster/without.sh`. Run it once more before you call this module done.
