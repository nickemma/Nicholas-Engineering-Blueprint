# 02 Ownership, moves, and borrows

> Module: Rust foundations · Time: ~6 h · Builds on: 01

## The problem

Two bugs you met in Go are really one question: who owns this memory?

In Core 01, `-race` caught two goroutines changing the same map. Go let both of them hold it; the race detector only found the problem because a test happened to run them at the same moment. And Go never made you ask when memory is freed, because its garbage collector pauses now and then to find what's no longer used.

`klog` reads records into a buffer and hands each payload to its caller as a view into that buffer. Now picture the reader reusing the buffer for the next record while the caller still holds the old view. In Go, the GC keeps the memory alive, but the caller silently reads the *next* record's bytes. In C, the memory may already be freed and handed to someone else. Either way the program runs, and it's wrong.

Rust has no garbage collector and needs no race detector for this. Three rules, checked when you compile, settle who owns each value, when it's freed, and who may change it. This lesson is those three rules. They're the heart of Rust, so take your time: every lesson after this one leans on them.

## The mental model

~~~text
 let line = String::from("job");

 stack: line ┌─────────┬────────┬──────────┐        heap
             │ pointer │ len: 3 │ cap: 3   │ ──────▶ ┌───┬───┬───┐
             └─────────┴────────┴──────────┘         │ j │ o │ b │
                 the owner: one handle               └───┴───┴───┘

 let other = line;      MOVE: the three words are copied into `other`,
                        and `line` can never be used again. Still one owner.

 let view: &str = &other;    BORROW: a pointer and a length, lent by the owner.
                             The owner can't free or change the bytes while it's lent.

 } // end of scope: the owner is dropped, and the heap bytes are freed. Exactly once.
~~~

The three rules:

1. **Every value has exactly one owner**, a variable or another value that holds it.
2. **When the owner goes out of scope, the value is dropped**: its memory is freed, right there, by code the compiler inserts.
3. **You can lend a value out**: to any number of readers (`&T`) **or** to one writer (`&mut T`), never both at once, and never for longer than the owner lives.

## The pattern

**Pass the weakest thing the function needs.** Take `&T` to read, `&mut T` to change in place, and `T` (ownership) only when the function keeps or consumes the value. The signature then tells every caller what happens to their data.

## Build it

### Step 1: An owned string and a borrowed one

Rust has two string types, and the difference is ownership:

- `String` **owns** its text: a growable buffer on the heap (the drawing above). `String::from("job")` makes one.
- `&str` **borrows** text that someone else owns: a pointer and a length. A string literal like `"job"` is a `&str` too; its bytes are part of the compiled program.

From this lesson on, most code goes in a **library**: `src/lib.rs` and the modules it lists. The library holds code that programs and tests share. `src/main.rs` stays a small program on top. Create `src/lib.rs`:

<!-- file: src/lib.rs -->
~~~rust
pub mod ownership;
~~~

`mod ownership;` says "there's a module called `ownership`, in `src/ownership.rs`". `pub` makes it visible outside the library. Create `src/ownership.rs`:

<!-- file: src/ownership.rs -->
~~~rust
pub fn first_word(text: &str) -> Option<&str> {
    text.split_whitespace().next()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_borrow_points_into_the_original_text() {
        let input = String::from("resize cover");
        let word = first_word(&input).unwrap();
        assert_eq!(word, "resize");
        assert_eq!(word.as_ptr(), input.as_ptr());
    }
}
~~~

- `first_word` borrows some text and returns a borrowed piece of it, or `None` if there are no words. `split_whitespace()` yields the words one at a time, and `.next()` takes the first. (Lesson 04 covers these **iterators** properly.)
- `&input` lends the `String` as a `&str`. Rust converts `&String` to `&str` automatically when a function asks for one.
- `.unwrap()` takes the value out of `Some`, and panics on `None`. That's fine in a test, where a panic is a failure you want to see. In real code you'd `match`.
- The last assertion is the point: `as_ptr()` gives the address of the first byte, and both are the same. The returned word **is** part of `input`'s buffer. Nothing was copied.

~~~bash
cargo test --quiet
~~~

<!-- run: cargo test --quiet ownership 2>&1 | grep -q '1 passed' -->

~~~text
running 1 test
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s


running 2 tests
..
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s


running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

Three test runs now: the library's tests (1), the program's tests from lesson 01 (2), and **doc tests** (0), examples written inside documentation comments, which Cargo also compiles and runs. You don't have any yet.

### Step 2: A move

Assigning a `String` to another variable **moves** it. Create `drills/moved.rs`:

<!-- file: drills/moved.rs -->
~~~rust
fn main() {
    let first = String::from("job");
    let second = first;
    println!("{first} {second}");
}
~~~

~~~bash
bash drills/run.sh drills/moved.rs
~~~

<!-- run: bash drills/expect-error.sh drills/moved.rs E0382 -->

~~~text
error[E0382]: borrow of moved value: `first`
 --> drills/moved.rs:4:16
  |
2 |     let first = String::from("job");
  |         ----- move occurs because `first` has type `String`, which does not implement the `Copy` trait
3 |     let second = first;
  |                  ----- value moved here
4 |     println!("{first} {second}");
  |                ^^^^^ value borrowed here after move
  |
help: consider cloning the value if the performance cost is acceptable
  |
3 |     let second = first.clone();
  |                       ++++++++

error: aborting due to 1 previous error

For more information about this error, try `rustc --explain E0382`.
~~~

Read the three labels in order: where the value was made, where it moved, where you tried to use it afterwards. `let second = first` copied the three-word handle (pointer, length, capacity) into `second`. If `first` stayed usable, there would be two owners of one heap buffer, and at the end of `main` both would free it. Freeing memory twice corrupts the allocator; in C it's a classic security bug. Rust's answer is that `first` is simply gone: one owner, one free.

Passing a value to a function moves it too, exactly like assignment. You'll see that in step 4.

### Step 3: Copy and clone

The error said `String` "does not implement the `Copy` trait". Some types are **Copy**: they're small, they live entirely in their bytes, and they own nothing on the heap. Copying their bytes makes a complete, independent value, so the original stays usable. Integers, floats, `bool`, `char` and shared references `&T` are all Copy.

When you do want a second, independent `String`, ask for it with `.clone()`: a **deep copy**, with its own heap buffer. Create `drills/clone.rs`:

<!-- file: drills/clone.rs -->
~~~rust
fn main() {
    let first = String::from("job");
    let second = first.clone();
    println!("{first} {second}");
    println!("same heap bytes? {}", first.as_ptr() == second.as_ptr());

    let a: u64 = 5;
    let b = a;
    println!("{a} {b}");
}
~~~

~~~bash
bash drills/run.sh drills/clone.rs
~~~

<!-- run: bash drills/run.sh drills/clone.rs | grep -qx 'same heap bytes? false' -->

~~~text
job job
same heap bytes? false
5 5
~~~

The clone has its own buffer. `a` is still usable after `let b = a`, because `u64` is Copy. In Rust, an expensive copy always has `.clone()` written somewhere, so you can find it. Go copies a struct full of fields on every assignment without a word.

### Step 4: Watch values being dropped

Rule 2 says a value is dropped when its owner goes out of scope. You can watch it happen. The drill below uses two things you'll meet properly in lessons 03 and 04: a `struct`, a type with named fields, and `impl Drop`, which attaches code that runs when a value is dropped. Read `impl Drop for Noisy { fn drop ... }` as "when a `Noisy` is freed, print its name".

Create `drills/drops.rs`, and before you run it, predict the order of the six lines:

<!-- file: drills/drops.rs -->
~~~rust
struct Noisy {
    name: String,
}

impl Drop for Noisy {
    fn drop(&mut self) {
        println!("drop {}", self.name);
    }
}

fn consume(value: Noisy) {
    println!("consume got {}", value.name);
}

fn main() {
    let a = Noisy { name: String::from("a") };
    {
        let b = Noisy { name: String::from("b") };
        println!("inner scope ends, {} still here", b.name);
    }
    let c = Noisy { name: String::from("c") };
    consume(c);
    println!("main ends, {} still here", a.name);
}
~~~

~~~bash
bash drills/run.sh drills/drops.rs
~~~

<!-- run: bash drills/run.sh drills/drops.rs | tr '\n' '|' | grep -qx 'inner scope ends, b still here|drop b|consume got c|drop c|main ends, a still here|drop a|' -->

~~~text
inner scope ends, b still here
drop b
consume got c
drop c
main ends, a still here
drop a
~~~

- `b` lives in the inner `{ }` block. It's dropped at that block's closing brace, before `c` even exists.
- `c` **moved** into `consume`. The function's parameter became the owner, so `c` was dropped when `consume` returned, not at the end of `main`.
- `a` is dropped last, when `main` ends.

The freeing isn't decided while the program runs, the way a garbage collector decides: the compiler places it, at a point you can read off the code. That's why Rust can run with no collector and no pauses, which is exactly what a data plane needs.

### Step 5: Borrow to read, borrow to change, or take ownership

**Your turn.** Add two functions to `src/ownership.rs`, after `first_word`:

- `add_separator`, which appends `" | "` to a `String` the caller still owns afterwards.
- `into_bytes`, which turns a `String` into its bytes, a `Vec<u8>`, without copying them. The caller hands the string over for good.

Then add a test, `mutation_then_transfer`, that starts with `"job"`, adds the separator, converts it, and checks the result is the bytes of `"job | "`.

<details>
<summary>Hint 1</summary>

Pick each parameter type from the pattern. The caller keeps the string but it changes: `&mut String`. The caller gives the string away: `String`. To pass a mutable borrow, the caller writes `&mut input`, and `input` itself must be declared `let mut`.

</details>

<details>
<summary>Hint 2</summary>

`String` has `push_str(&str)` to append, and `into_bytes()`, which takes the `String` by value and returns its buffer as a `Vec<u8>`. `b"job | "` is a **byte string** literal: the bytes of that text, which `assert_eq!` can compare with a `Vec<u8>`.

</details>

<details>
<summary>The answer</summary>

<!-- edit: src/ownership.rs -->
~~~rust
    text.split_whitespace().next()
}
~~~

~~~rust
    text.split_whitespace().next()
}

pub fn add_separator(line: &mut String) {
    line.push_str(" | ");
}

pub fn into_bytes(line: String) -> Vec<u8> {
    line.into_bytes()
}
~~~

<!-- edit: src/ownership.rs -->
~~~rust
        assert_eq!(word.as_ptr(), input.as_ptr());
    }
~~~

~~~rust
        assert_eq!(word.as_ptr(), input.as_ptr());
    }

    #[test]
    fn mutation_then_transfer() {
        let mut input = String::from("job");
        add_separator(&mut input);
        let bytes = into_bytes(input);
        assert_eq!(bytes, b"job | ");
    }
~~~

</details>

~~~bash
cargo test ownership
~~~

<!-- run: cargo test --quiet ownership 2>&1 | grep -q '2 passed' -->

~~~text
    Finished `test` profile [unoptimized + debuginfo] target(s) in 0.03s
     Running unittests src/lib.rs (target/debug/build/klog/e1288ea047cfbae3/out/klog-e1288ea047cfbae3)

running 2 tests
test ownership::tests::mutation_then_transfer ... ok
test ownership::tests::a_borrow_points_into_the_original_text ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

     Running unittests src/main.rs (target/debug/build/klog/ddc510db7e1b6281/out/klog-ddc510db7e1b6281)

running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s
~~~

`cargo test ownership` runs only the tests whose names contain `ownership`, so the program's two tests show as "filtered out". Tests run in parallel, so the two `ok` lines can come in either order. Read the three signatures as promises:

| Signature | Promise to the caller |
|---|---|
| `first_word(text: &str)` | "I'll only read it, and give it back" |
| `add_separator(line: &mut String)` | "I'll change it, then give it back" |
| `into_bytes(line: String)` | "It's mine now" |

After `into_bytes(input)`, `input` is moved: the test couldn't use it again even if it wanted to. And `into_bytes` didn't copy anything: the `Vec<u8>` took over the very same heap buffer the `String` had.

### Step 6: The borrow rule

Rule 3 says one writer **or** many readers. Here's why it matters, in the exact shape of the `klog` bug from the top. A `Vec<u8>` (made with `vec![...]`) is a growable array that owns a heap buffer. When `push` needs more room than the buffer has, it allocates a bigger buffer, copies everything across, and frees the old one. Create `drills/alias.rs`:

<!-- file: drills/alias.rs -->
~~~rust
fn main() {
    let mut bytes = vec![1, 2, 3];
    let view = &bytes[..2];
    bytes.push(4);
    println!("{view:?}");
}
~~~

`&bytes[..2]` borrows the first two elements as a slice (`..2` is the range "up to, not including, 2"), and `{view:?}` prints it in debug format.

~~~bash
bash drills/run.sh drills/alias.rs
~~~

<!-- run: bash drills/expect-error.sh drills/alias.rs E0502 -->

~~~text
error[E0502]: cannot borrow `bytes` as mutable because it is also borrowed as immutable
 --> drills/alias.rs:4:5
  |
3 |     let view = &bytes[..2];
  |                 ----- immutable borrow occurs here
4 |     bytes.push(4);
  |     ^^^^^^^^^^^^^ mutable borrow occurs here
5 |     println!("{view:?}");
  |                ---- immutable borrow later used here
~~~

(The last lines of each error are always the same, so from here on they're left out.) If this compiled, `push` could move the buffer while `view` still pointed at the old one, and the `println!` would read freed memory. That's a **use after free**, one of the most common security bugs in C and C++. Rust rejects it before the program exists.

Look at the third label: "immutable borrow **later used** here". A borrow lasts until its last use, not until the end of the block. Create `drills/alias_fixed.rs`, which only moves the `println!` up:

<!-- file: drills/alias_fixed.rs -->
~~~rust
fn main() {
    let mut bytes = vec![1, 2, 3];
    let view = &bytes[..2];
    println!("{view:?}");
    bytes.push(4);
    println!("{bytes:?}");
}
~~~

~~~bash
bash drills/run.sh drills/alias_fixed.rs
~~~

<!-- run: bash drills/run.sh drills/alias_fixed.rs | grep -qx '\[1, 2, 3, 4\]' -->

~~~text
[1, 2]
[1, 2, 3, 4]
~~~

The view's last use comes before the `push`, so the borrows don't overlap and it compiles. When you hit E0502, look for that "later used here" line: often the fix is to finish with the borrow sooner, not to copy the data.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

Without running anything, answer these, then check each one with a drill:

1. In `mutation_then_transfer`, add `println!("{input}");` after the `into_bytes` line. Which error, and which three labels?
2. In `drops.rs`, change `consume(c);` to `consume_ref(&c);`, with `fn consume_ref(value: &Noisy)`. Where does `drop c` move to, and why?
3. Draw the stack and heap after `let bytes = into_bytes(input);`. Who owns the buffer?

<details>
<summary>Answers</summary>

1. E0382, borrow of a moved value: `input` was made at `let mut input`, moved into `into_bytes`, then used after the move.
2. `drop c` now prints after `main ends, a still here` and **before** `drop a`: `consume_ref` only borrowed it, so `c` lives until the end of `main`. Values in one scope are dropped in reverse order of creation, so `c` goes before `a`.
3. `bytes` owns the same heap buffer `input` used to own; `input` has been moved and no longer owns anything.

</details>

This proves you can predict moves, drops and borrow conflicts in small programs. It doesn't cover borrows that a function **returns**, where the compiler needs to know which input the result borrows from. That's lifetimes, in lesson 05.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `borrow of moved value` (E0382) | The value moved, by assignment or into a function, and was used afterwards | Borrow instead (`&x`), or `.clone()` if you really need two |
| `cannot borrow ... as mutable because it is also borrowed as immutable` (E0502) | A reader's borrow is still used after a change | Finish with the reader before the change ("later used here" shows where) |
| `cannot borrow ... as mutable more than once at a time` (E0499) | Two `&mut` borrows overlap | Use one, finish with it, then make the next |
| `cannot borrow ... as mutable, as it is not declared as mutable` (E0596) | `&mut x` on a binding without `mut` | Declare it `let mut x` |
| `expected String, found &str` | A function takes an owned `String` and got a literal | Pass `"job".to_string()`, or change the parameter to `&str` if it only reads |
| A test passes values you can't use afterwards | The function takes ownership | Change the parameter to `&T` if it doesn't need to keep the value |

Read more: [The Rust Programming Language](https://doc.rust-lang.org/book/), chapter [4 Understanding ownership](https://doc.rust-lang.org/book/ch04-00-understanding-ownership.html).
