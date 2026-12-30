# Round 03: a cache with expiry

> 45 minutes · Start your clock now

## The question

Build a cache that several services share.

~~~bash
./cache -listen 127.0.0.1:9000 -capacity 1000
~~~

Clients connect over TCP and send lines. Each one gets one line back:

| Line | Answer |
|---|---|
| `SET KEY TTL VALUE` | `ok`. The entry is good for `TTL` milliseconds. If there was one with this key, the new value and the new time replace it |
| `GET KEY` | `value VALUE`, or `none` |
| `LEN` | `entries N`: how many entries there are now |

~~~text
$ nc 127.0.0.1 9000
SET city 60000 Port Harcourt
ok
GET city
value Port Harcourt
GET country
none
LEN
entries 1
~~~

- There are never more than `-capacity` entries. If a new key comes and there's no room, the entry goes that was **used longest ago**. `GET` and `SET` both count as use.
- Nobody ever gets an entry after its time. `GET` doesn't give it more time.
- An expired entry goes before one that's still good, whichever was used last.
- Expired entries leave within two seconds, even if nobody asks for them or for anything else.
- A `SET` into a full cache is as quick with 100,000 entries as with 100.
- Many clients work with it at the same time, and a silent one doesn't hold up the others.

A key has no spaces. A value can have some, and is never longer than 1,000 bytes. You may answer a line that makes no sense with `error`.

<details><summary>Stuck after ten minutes?</summary>

You need the same entries in two orders: by last use, and by the end of their time. Which structure gives you each one quickly, and how does an entry leave both at once?
</details>

## When the time is up

~~~bash
python3 interviews/coding/check.py cache ./cache
~~~

It takes about 5 seconds.

## Follow-up questions

Five minutes each, out loud.

1. 5,000 clients ask for the same key in the moment when it expires. Each of them now loads it from the database. How do you make it one?
2. The capacity should be in megabytes, not in entries. What's harder now?
3. A nightly job reads every key once. In the morning, the cache is useless. Why, and what would you change?
4. Every `GET` takes the lock, because it changes the order. How could you avoid that, and which promise from this page would you break?

Then the [score sheet](README.md#the-score-sheet).
