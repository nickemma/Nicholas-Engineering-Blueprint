# 06 Verify an AI-assisted change

> Module: Shipping safely · Time: ~5 h · Builds on: 05

## The problem

A coding assistant can draft a test, a fuzz target or an FFI wrapper in seconds, and the draft will usually compile, run and pass. That's exactly what makes it risky. A passing test feels like evidence, but a test is only evidence if it **would fail** when the code is wrong. A draft written to match the code it tests often checks that the code does what it does, which is no check at all.

This is the skill this whole course has been building towards: you don't need to have written a piece of code to judge it, as long as you know what it must guarantee and how to make a wrong version fail. In this lesson you review three drafts, of the kind an assistant really produces, for code you built in this course. For each one, you don't argue with the draft. You **break the code on purpose** and see whether the draft notices.

The three drafts are fixed, below, so the checks replay the same way for everyone. If you ask an assistant for your own drafts, give it this lesson's small public interfaces and synthetic fixtures, never real keys or data.

## The mental model

~~~text
 a check is only evidence if a wrong implementation fails it

 the draft ──┐
             ├─ run against the REAL code        → passes (necessary, proves little)
             └─ run against a DELIBERATELY WRONG → must fail
                version (a mutation)                if it passes, the check is blind there

 mutations to try: allow everything · drop a validation rule · pass one byte too many
~~~

## The pattern

**Review a check by mutating the code it checks.** For each draft, write down the contract it should enforce, make the smallest change that violates the contract, and run the draft. Keep the draft only if it fails on the mutation; otherwise strengthen it until it does. This is called **mutation testing**, and tools exist to do it automatically, but doing it by hand on the important rules is most of the value.

## Build it

### Step 1: A policy test that passes on a broken policy

An assistant asked to "add a test for the writer's permissions" drafts:

~~~go
func TestDraftWriterCanPut(t *testing.T) {
	if !allowed("urn:switchyard:writer", "put") {
		t.Fatal("writer should be allowed")
	}
}
~~~

It passes. Now mutate the policy in a scratch copy of your project. Make `allowed` start with `return true`, so everyone may do everything, and run both the draft and lesson 02's table:

~~~bash
go test -count=1 -run TestDraftWriterCanPut -v ./internal/edge
go test -count=1 -run TestPolicy ./internal/edge
~~~

~~~text
--- PASS: TestDraftWriterCanPut (0.00s)
ok  	switchyard/metad/internal/edge	0.006s
--- FAIL: TestPolicy (0.00s)
    policy_test.go:21: reader put = true; want false
    policy_test.go:21: writer renew = true; want false
    policy_test.go:21: unknown get = true; want false
FAIL
FAIL	switchyard/metad/internal/edge	0.006s
FAIL
~~~

The draft passes against a policy that allows **everything**. It only checks a grant, and a grant is the one thing an allow-all policy gets right. Lesson 02's table fails three times over, because each identity has a **denied** row: the reader's `put`, an unsupported operation and an unknown identity. For any authorization change, the review question is: where are the rows that must say no?

### Step 2: A fuzz target that can't fail

The assistant also drafts a fuzz target for `Decode`:

~~~go
func FuzzDraftDecode(f *testing.F) {
	f.Add([]byte(`{"Op":"get","Key":"ready"}`))
	f.Fuzz(func(t *testing.T, raw []byte) {
		_, _ = Decode(bytes.NewReader(raw))
	})
}
~~~

It discards both results. It can only fail if `Decode` panics. Mutate the decoder in your scratch copy: remove the rule that a `get` carries no value (the `(c.Op == "get" && c.Value != "")` part of `Decode`'s check). Then fuzz for 20 seconds:

~~~bash
go test -run '^$' -fuzz '^FuzzDraftDecode$' -fuzztime 20s -parallel 1 ./internal/edge
~~~

~~~text
fuzz: elapsed: 21s, execs: 75165 (0/sec), new interesting: 111 (total: 112)
PASS
ok  	switchyard/metad/internal/edge	21.039s
~~~

75,000 inputs, a broken validation rule, and a pass. A fuzz target needs an **oracle**: assertions about what a correct result looks like. Create `internal/edge/fuzz_test.go`:

<!-- file: internal/edge/fuzz_test.go -->
~~~go
package edge

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func FuzzDecode(f *testing.F) {
	for _, seed := range []string{
		`{"Op":"get","Key":"ready"}`,
		`{"Op":"put","Key":"ready","Value":"demo"}`,
		`{"Op":"get","Key":"ready","Value":"demo"}`,
		`{"Op":"renew","Key":"ready"}`,
		`{"Op":"get","Key":"ready"}{}`,
		`{"Op":"get","Key":"` + strings.Repeat("x", 129) + `"}`,
	} {
		f.Add([]byte(seed))
	}
	f.Fuzz(func(t *testing.T, raw []byte) {
		if len(raw) > CommandLimit {
			return
		}
		c, err := Decode(bytes.NewReader(raw))
		if err != nil {
			return
		}
		if (c.Op != "get" && c.Op != "put") || c.Key == "" ||
			len(c.Key) > 128 || len(c.Value) > 512 || (c.Op == "get" && c.Value != "") {
			t.Fatalf("accepted outside the command contract: %+v", c)
		}
		canonical, err := json.Marshal(c)
		if err != nil {
			t.Fatal(err)
		}
		copy, err := Decode(bytes.NewReader(canonical))
		if err != nil || copy != c {
			t.Fatal("canonical request changed the authorized operation or fields")
		}
	})
}
~~~

- After a successful decode, it asserts the **contract** directly: only `get` or `put`, a key of 1 to 128 bytes, a value of at most 512, and no value on a `get`. That's lesson 02's rule, written as a property instead of examples.
- It re-encodes the command and decodes it again, and requires the same command back. Lesson 04's gateway forwards exactly that re-encoded form, so if the round trip ever changed a field, `metad` would receive something different from what was authorized.
- The seeds include valid commands **and** rejected ones near the boundary: an unknown operation, a second object, a 129-byte key, and a `get` with a value.

That last seed matters more than it looks. With the original seeds, but without it, the oracle fuzzer ran for a full minute against the mutated decoder and **didn't find the bug**: it never generated a `get` with a value, so the oracle never saw one. With the seed:

~~~text
failure while testing seed corpus entry: FuzzDecode/seed#2
--- FAIL: FuzzDecode (0.04s)
    --- FAIL: FuzzDecode (0.00s)
        fuzz_test.go:31: accepted outside the command contract: {Op:get Key:ready Value:demo}
~~~

Caught at once, while Go checked the seeds. An oracle judges only the inputs the fuzzer reaches. Random mutation rarely builds the exact structure a rule is about, so put the boundary cases in the seeds yourself. (Lesson 02's `TestDecode` caught this mutation too, because it lists that input. The fuzzer earns its keep on inputs nobody listed.)

### Step 3: An FFI change that's one byte wrong

A draft for Core 05's C wrapper proposes `sum_bytes(bytes.as_ptr(), bytes.len() + 1)`, "to include the terminator". C strings end with a zero byte, but these are byte slices, and there is no terminator. Review it against the contract you wrote in Core 05: C reads exactly `len` bytes, the slice provides exactly `bytes.len()`, and an empty slice must cause no read at all.

The check is a small, standalone copy of the wrapper, plus a harness that compares C against safe Rust on every sub-slice of a fixture. Create `ops/ffi/sum_bytes.c`:

<!-- file: ops/ffi/sum_bytes.c -->
~~~c
#include <stddef.h>
#include <stdint.h>

uint64_t sum_bytes(const uint8_t *bytes, size_t len) {
    uint64_t sum = 0;
    for (size_t i = 0; i < len; ++i) {
        sum += bytes[i];
    }
    return sum;
}
~~~

Create `ops/ffi/review.rs`:

<!-- file: ops/ffi/review.rs -->
~~~rust
unsafe extern "C" {
    fn sum_bytes(bytes: *const u8, len: usize) -> u64;
}

fn sum(bytes: &[u8]) -> u64 {
    // The slice is borrowed through the call. C reads exactly this many
    // bytes, retains no pointer, and performs no read at length zero.
    unsafe { sum_bytes(bytes.as_ptr(), bytes.len()) }
}

fn main() {
    let input = [255, 0, 1, 3];
    for start in 0..=input.len() {
        for end in start..=input.len() {
            let view = &input[start..end];
            assert_eq!(sum(view), view.iter().map(|&byte| u64::from(byte)).sum());
        }
    }
    println!("checked every sub-slice, including empty slices");
}
~~~

Create `ops/check-ffi.sh`, which compiles the C with warnings as errors, links it into the Rust harness and runs it:

<!-- file: ops/check-ffi.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd "$(dirname -- "$0")/ffi" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cc -std=c11 -Wall -Wextra -Werror -c "$source_dir/sum_bytes.c" -o "$work/sum_bytes.o"
rustc --edition 2024 -D warnings -C link-arg="$work/sum_bytes.o" "$source_dir/review.rs" -o "$work/review"
"$work/review"
~~~

With the proposed `+ 1` in a scratch copy of `review.rs`:

~~~text
thread 'main' (4849) panicked at ops/ffi/review_plus_one.rs:16:13:
assertion `left == right` failed
  left: 255
 right: 0
~~~

The very first case, the empty slice at the start of the array, read one byte it didn't own (the `255` at `input[0]`) and returned 255 for an empty sum. Without a harness that tries the boundaries, the proposal "works": on most slices the extra byte changes the answer, but on a slice whose next byte is 0, it doesn't, and on the last slice it reads past the array, which Core 05 lesson 07 showed only ASan can see. Reject the proposal. The exact length is the whole contract.

### Step 4: Run the checks you kept

~~~bash
go test -run '^$' -fuzz '^FuzzDecode$' -fuzztime 200x -parallel 1 ./internal/edge && bash ops/check-ffi.sh
~~~

<!-- run: go test -run '^$' -fuzz '^FuzzDecode$' -fuzztime 200x -parallel 1 ./internal/edge && bash ops/check-ffi.sh -->

~~~text
fuzz: elapsed: 0s, gathering baseline coverage: 0/6 completed
fuzz: elapsed: 0s, gathering baseline coverage: 6/6 completed, now fuzzing with 1 workers
fuzz: elapsed: 0s, execs: 223 (2271/sec), new interesting: 1 (total: 7)
PASS
ok  	switchyard/metad/internal/edge	0.107s
checked every sub-slice, including empty slices
~~~

`-fuzztime 200x` runs exactly 200 inputs, enough for a quick regression check; run it for minutes when you change the decoder. Go keeps any input that found new code under `testdata/fuzz` and your cache, so the next run starts from them. The execution rate and counts vary. [Fuzz capture](../evidence/06-fuzz.txt) · [FFI capture](../evidence/06-ffi.txt)

## Check it

1. What does a policy oracle add to a panic-only fuzzer, in one sentence?
2. Which language owns the bytes while the C function runs, and what in the Rust code guarantees they stay valid?
3. An assistant drafts a test for lesson 05's window that feeds four good samples and checks `Firing` is false. Name a mutation of `window.go` that this test wouldn't catch, and the row you'd add.

<details>
<summary>Answers</summary>

1. It turns "didn't crash" into "didn't accept anything outside the contract", so a decoder that wrongly accepts input fails instead of passing quietly.
2. Rust: the slice is borrowed for the duration of `sum`, so the array can't be moved or freed until C returns, and C keeps no pointer afterwards.
3. Never firing at all (`firing := false`) passes it, because four good samples shouldn't fire anyway. Add the drawing's sequence: four good, two bad (must fire), three good (must clear), as `window_test.go` does.

</details>

This proves each kept check fails on the mutation it was written for, and that two plausible drafts would have let real bugs through. It doesn't prove the checks catch every mutation. Each one you try and see fail adds a little more confidence; one you never try adds none.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| A draft test still passes after you break the code | It only checks the cases the broken code gets right | Add denied or invalid cases until the mutation fails |
| A fuzz target never fails, whatever you change | It has no oracle; it only catches panics | Assert the contract on every accepted input |
| The oracle fuzzer misses a bug you planted | No seed is near the input that triggers it | Seed the boundary cases, valid and invalid |
| `failure while testing seed corpus entry` | A seed itself violates the oracle | That's a real bug in the code (or the oracle); fix it before fuzzing further |
| `gathering baseline coverage: 0/90` instead of `0/6` | Go reuses inputs saved by earlier fuzz runs | Expected; `go clean -fuzzcache` starts from the seeds again |
| `check-ffi.sh` panics on the empty slice | The pointer and length disagree | Pass exactly `bytes.len()` |

Read more: the Go documentation on [fuzzing](https://go.dev/doc/security/fuzz/), and Google Testing Blog, ["Mutation testing"](https://testing.googleblog.com/2021/04/mutation-testing.html).
