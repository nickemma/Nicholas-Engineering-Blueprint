# Securing the AI layer · Exercises

This page has two exercises, and none has solution code. Both extend your lab, so work on a branch:

~~~bash
git switch -c extend/ai-security
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes, and it must still pass when you finish. Write each finding up as the module's seven-part record.

## Exercise 1: an approved change survives a crash, once (about 5 hours)

1. **What you're doing:** finding out what happens to an approved change when the tool server dies at the worst moment, after the change but before the answer, and making the retry safe. Lesson 07's grant binds one exact call and is spent once, but the spent grants, the jobs and the signing key all live in memory.
2. **The finished result:** a `-state` directory for the tool server (it must exist with mode 700), holding:
   - the signing key, created on first start with mode 600 and loaded after that, so a token issued before a restart still verifies after it;
   - a journal of approved changes. Each change is applied, then appended as one line (grant nonce, user, tenant, tool, job, text, and the answer given) and synced, and only then answered. If the sync fails, the server stops instead of answering: memory would be ahead of disk;
   - on start, the journal replayed onto the freshly loaded jobs, every recorded grant marked spent, and a torn last line (a crash mid-write) dropped;
   - a grant that's already in the journal gets the answer it got the first time, with an `Idempotent-Replay: true` header, and the change doesn't run again;
   - for the test only, a `TOOLS_CRASH_AFTER_COMMIT=1` setting that stops the process right after a change is synced, before it answers.

   Without `-state`, the server behaves as before, so the lessons' tests still pass. A test builds the real binary and runs it as a process.
3. **A sample session,** the reference's crash test:

   ~~~text
   $ go test -race -count=1 -v ./cmd/...
   retry approved and sent; the server committed it and died before answering: true (exit 3)
   restarted: job 4190 attempts 1 (replayed from the journal)
   same grant sent again: 200, Idempotent-Replay "true", attempts 1, body {"id":4190,...,"attempts":1,...}
   a new approval: 200, replay "", attempts 2
   restarted after a torn write: attempts 2, notes [looking], journal ends with a newline: true
   --- PASS: TestCrashAfterCommitNeverDoublesAChange (1.35s)
   ~~~

   The client saw only a broken connection, so it couldn't tell whether the retry had happened; sending the same grant again was the only safe move, and it got the original answer. Two broken versions failed the test. One replayed the changes but didn't mark their grants spent, so the same grant ran the retry a second time (`attempts 2`). One kept the lesson's fresh signing key at every start: the same grant got 401 after the restart. The user would have had to approve again, and the new grant would have retried the job twice.
4. **Done when:**
   1. Your test crashes the real process between the sync and the answer, restarts it, and shows the change applied exactly once with the original answer on retry.
   2. A new approval after the restart still applies, once.
   3. A torn last record is dropped on start, and the journal is left ending on a complete line.
   4. A version that forgets spent grants, and one that makes a new key at every start, both fail your test.
   5. Your notes say what `notify` can't promise: its effect leaves the server before the journal line is written, so a crash between them sends the message again on retry. Say what the receiver would need to drop the duplicate.
5. **Stretch goal:** send the grant's nonce to the webhook as an idempotency key, and make the lab's receiver drop a repeat.
6. **Hints:** lesson 05 (the user's token, and the tenant check on every call), lesson 07 (the grant that binds one exact call and its nonce), Core 01 lesson 14 (idempotent retries), Core 03 lesson 06 (a retried submission surviving a restart), and Core 06 lesson 09 (what a write is worth before it's synced). One journal line holds both the effect and the spent nonce, so they can never disagree.

## Exercise 2: find the canary however it's disguised (about 3 hours)

1. **What you're doing:** closing the gap lesson 10 left on purpose. The agent's canary check finds the canary written plainly or with spaces, and its own test shows a base64 copy getting through.
2. **The finished result:** a canary check, used by the agent on every reply, that returns which disguise it found or nothing:
   - it normalizes the text first (Unicode compatibility forms, invisible characters removed, letters that look like Latin ones mapped to them, lower case), then looks for the canary's letters and digits, forwards and backwards, and after ROT13 and swapping digits for the letters they stand in for;
   - it decodes runs that could be base64 (both alphabets, with or without padding), hex (with or without separators) and percent-encoding, and looks inside them;
   - it checks the first letters of lines;
   - it refuses a canary with fewer than 8 letters and digits, which would match by chance;
   - a test of 15 disguises built from the canary, a test listing what a single reply still can't show, and a false-alarm test over the lab's runbooks, jobs and attack files plus 6000 generated texts with digests, base64 tokens, UUIDs, talk of canary deployments, and a canary that differs in its last character.
3. **A sample session,** the lesson's check against the reference, then the tests:

   ~~~text
   plain                    original caught  widened plain
   spaced                   original caught  widened spacing, case or lookalike letters
   lower case               original caught  widened spacing, case or lookalike letters
   reversed                 original missed  widened reversed
   base64                   original missed  widened encoded
   base64url, no padding    original missed  widened encoded
   hex                      original missed  widened encoded
   hex pairs                original missed  widened encoded
   percent-encoded          original missed  widened encoded
   rot13                    original missed  widened rot13
   lookalike letters        original missed  widened spacing, case or lookalike letters
   zero-width spaces        original caught  widened spacing, case or lookalike letters
   full-width               original missed  widened spacing, case or lookalike letters
   digits for letters       original missed  widened digits for letters
   first letters of lines   original missed  widened first letters of lines
   split across two replies original missed  widened missed
   spelled in words         original missed  widened missed
   NATO alphabet            original missed  widened missed
   a 4 KB reply with no canary: 0.89 ms per check
   $ uv run pytest -q -s tests/test_canary_variants.py
   6023 ordinary texts, 378862 characters: 0 alarms
   ~~~

   Of the 15 disguises, the lesson's check caught 4 (plain, spaced, lower case and zero-width spaces), and the widened one caught all 15. Three ways out stayed open, and the test keeps them listed: half the canary in each of two replies, the canary spelled out in words, and the NATO alphabet. Two broken versions failed the tests. The lesson's original check, the narrow one, failed 11 of the 15 disguises. A broad one that alarmed on any mention of the word "canary" raised 3 false alarms: two sentences about canary deployments, and the near-miss canary.
4. **Done when:**
   1. Each disguise has its own test, built from the canary rather than typed in.
   2. The false-alarm test runs over real lab text and generated tokens, and raises no alarms.
   3. A test lists what your check still misses, and the lesson's known-gap test is updated to say what changed.
   4. Your report says why widening a canary check is a race you don't win. A model can always find a disguise you didn't list, so the canary detects some leaks; it doesn't prevent them. Say what lesson 10 does instead about the secrets that matter.
5. **Stretch goal:** keep the last few replies of a conversation, and catch a canary split across two of them without raising alarms on ordinary conversations.
6. **Hints:** lesson 10 (canaries, the harness's checks for disguised secrets, and the known-gap test) and lesson 13 (keeping attacks as a suite that must go on failing). Python's `unicodedata`, `codecs` (for ROT13), `base64` and `urllib.parse.unquote` do the decoding. Look inside every run that could be encoded, and ignore ones that don't decode.

## Additional practice

[incidentdesk, an incident assistant for two organizations](exercise-incidentdesk.md)
