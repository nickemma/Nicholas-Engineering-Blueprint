# 05 Lifetimes and shared ownership

> Module: Rust foundations · Time: ~5 h · Builds on: 04

## The problem

In lesson 06, `klog`'s decoder hands back a record's payload as a slice that borrows the bytes it was given, with no copy. That's fast, and it raises a question lesson 02 didn't have to answer: when a function **returns** a borrow, what does it borrow from, and how long can the caller keep it? Get it wrong in C and the caller reads a buffer that has already been freed or reused. The program still runs, and a crash, or worse, wrong data, shows up much later.

The opposite problem comes up too: sometimes a value genuinely needs two owners, like a label shared by several report rows, with no single row in charge of freeing it. And some types contain themselves: a list node holds the rest of the list.

This lesson covers the three tools for these cases. **Lifetimes** describe borrows that cross a function boundary. **`Box`** puts a value on the heap under one owner. **`Rc`** lets a value have several owners.

## The mental model

~~~text
 fn longer<'a>(first: &'a str, second: &'a str) -> &'a str
                 └─────┬──────────────┬─────────────┘
           'a = a span of the program in which BOTH inputs are alive.
           The result is valid for that span, and no longer.

 caller:  let a = ...;           ────────────── a lives ──────────────┐
          { let b = ...;         ── b lives ──┐                       │
            r = longer(&a, &b);               │  'a can only be this  │
          }                      b dropped ───┘  short span           │
          use(r);  ✗  r might point into b, which is gone             │

 Box<T>:  stack [ptr] ──▶ heap [ T ]            one owner; freed when the Box is dropped
 Rc<T>:   stack [ptr] ─┐
          stack [ptr] ─┴─▶ heap [ count: 2 | T ]    several owners; freed when the count reaches 0
~~~

A **lifetime** isn't a length of time you choose. It's a name for "however long this borrow is valid", which the compiler works out from the code. Lifetime annotations don't change how long anything lives. They describe how the borrows in a signature are related, so the compiler can check every caller.

## The pattern

**Borrow when the caller keeps the data alive; own when the value must outlive its creator.** Return a borrow (with a lifetime that ties it to an input) when the data already lives somewhere else. Return an owned value (`String`, `Vec`, `Box`) when the function creates it. Reach for `Rc` only when no single owner makes sense.

## Build it

### Step 1: A returned borrow needs a source

A function takes two strings and returns the longer one, as a borrow. Create `drills/no_lifetime.rs`:

<!-- file: drills/no_lifetime.rs -->
~~~rust
fn longer(first: &str, second: &str) -> &str {
    if first.len() >= second.len() { first } else { second }
}

fn main() {
    println!("{}", longer("resize", "job"));
}
~~~

~~~bash
bash drills/run.sh drills/no_lifetime.rs
~~~

<!-- run: bash drills/expect-error.sh drills/no_lifetime.rs E0106 -->

~~~text
error[E0106]: missing lifetime specifier
 --> drills/no_lifetime.rs:1:41
  |
1 | fn longer(first: &str, second: &str) -> &str {
  |                  ----          ----     ^ expected named lifetime parameter
  |
  = help: this function's return type contains a borrowed value, but the signature does not say whether it is borrowed from `first` or `second`
help: consider introducing a named lifetime parameter
  |
1 | fn longer<'a>(first: &'a str, second: &'a str) -> &'a str {
  |          ++++         ++               ++          ++
~~~

The `help` line is the whole idea. The compiler checks each function on its own, using only signatures to check the code that calls it. A caller looking at `longer`'s signature can't tell whether the result borrows from `first` or from `second`, so it can't know how long the result is safe to use.

Why did `first_word` in lesson 02 need no annotation? It had **one** borrowed input, and the compiler applies a rule: with exactly one input reference, the output borrows from it. These rules are called **lifetime elision**, and they cover most functions. You only write lifetimes when the rules can't decide.

### Step 2: Name the lifetime

`longer<'a>` declares a lifetime parameter named `'a` (lifetimes start with an apostrophe), the way `<T>` declared a type parameter. `&'a str` uses it. The signature now says "both inputs are valid for at least `'a`, and so is the result". At each call, `'a` becomes the span in which **both** arguments are alive.

Create `src/sharing.rs`:

<!-- file: src/sharing.rs -->
~~~rust
pub fn longer<'a>(first: &'a str, second: &'a str) -> &'a str {
    if first.len() >= second.len() {
        first
    } else {
        second
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn view_borrows_an_input() {
        let a = String::from("resize");
        let b = String::from("job");
        assert_eq!(longer(&a, &b), "resize");
    }
}
~~~

Add it to `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod sharing;
~~~

~~~bash
cargo test sharing
~~~

<!-- run: cargo test --quiet sharing 2>&1 | grep -q '1 passed' -->

~~~text
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 8 filtered out; finished in 0.00s
~~~

Now see the check working at a call site. In `drills/outlive.rs`, `b` dies before the result is used:

<!-- file: drills/outlive.rs -->
~~~rust
fn longer<'a>(first: &'a str, second: &'a str) -> &'a str {
    if first.len() >= second.len() { first } else { second }
}

fn main() {
    let a = String::from("resize");
    let result;
    {
        let b = String::from("job");
        result = longer(&a, &b);
    }
    println!("{result}");
}
~~~

~~~bash
bash drills/run.sh drills/outlive.rs
~~~

<!-- run: bash drills/expect-error.sh drills/outlive.rs E0597 -->

~~~text
error[E0597]: `b` does not live long enough
  --> drills/outlive.rs:10:29
   |
 9 |         let b = String::from("job");
   |             - binding `b` declared here
10 |         result = longer(&a, &b);
   |                             ^^ borrowed value does not live long enough
11 |     }
   |     - `b` dropped here while still borrowed
12 |     println!("{result}");
   |                ------ borrow later used here
~~~

`result` actually points into `a` here ("resize" is longer), so this program would happen to work. The compiler rejects it anyway, because the **signature** allows `longer` to return `second`, and a different input could make it do so. A signature is a promise about every call, not only this one. That's what lets you change `longer`'s body later without re-checking its callers.

### Step 3: A borrow can't outlive its owner

Sometimes no annotation can help. Create `drills/dangling.rs`:

<!-- file: drills/dangling.rs -->
~~~rust
fn main() {
    println!("{}", make_label());
}

fn make_label() -> &'static str {
    let label = String::from("job");
    &label
}
~~~

~~~bash
bash drills/run.sh drills/dangling.rs
~~~

<!-- run: bash drills/expect-error.sh drills/dangling.rs E0515 -->

~~~text
error[E0515]: cannot return reference to local variable `label`
 --> drills/dangling.rs:7:5
  |
7 |     &label
  |     ^^^^^^ returns a reference to data owned by the current function
~~~

`label` is owned by `make_label`, so it's dropped when the function returns (lesson 02, rule 2). A reference to it would point at freed memory: a **dangling reference**. `'static` is the lifetime of "the whole run of the program", which string literals have because their bytes are part of the executable. Writing `'static` on the return type is a promise, and the compiler won't let the body break it. Annotations describe lifetimes; they can't make anything live longer.

The fix is to return what the function made, as an owned value: `fn make_label() -> String { String::from("job") }`. Ownership moves out to the caller, and nothing dangles.

### Step 4: Box, for a type that contains itself

A linked list is a node holding a value and the rest of the list. Create `drills/infinite.rs`:

<!-- file: drills/infinite.rs -->
~~~rust
enum List {
    Empty,
    Node(u32, List),
}

fn main() {
    let _list = List::Node(7, List::Node(3, List::Empty));
}
~~~

(A leading `_` in a name tells the compiler you know the variable isn't used.)

~~~bash
bash drills/run.sh drills/infinite.rs
~~~

<!-- run: bash drills/expect-error.sh drills/infinite.rs E0072 -->

~~~text
error[E0072]: recursive type `List` has infinite size
 --> drills/infinite.rs:1:1
  |
1 | enum List {
  | ^^^^^^^^^
2 |     Empty,
3 |     Node(u32, List),
  |               ---- recursive without indirection
  |
help: insert some indirection (e.g., a `Box`, `Rc`, or `&`) to break the cycle
  |
3 |     Node(u32, Box<List>),
  |               ++++    +
~~~

Rust needs to know every type's size when compiling: a local variable's bytes sit on the stack, and enum variants sit inline. A `List` would contain a `List`, which contains a `List`, and so on forever. **`Box<T>`** fixes it: it owns a `T` on the heap and is itself just a pointer, always the same size. Create `drills/box_size.rs` to see the sizes:

<!-- file: drills/box_size.rs -->
~~~rust
use std::mem::size_of;

enum List {
    Empty,
    Node(u32, Box<List>),
}

fn sum(list: &List) -> u32 {
    match list {
        List::Empty => 0,
        List::Node(value, tail) => value + sum(tail),
    }
}

fn main() {
    println!("u32:       {} bytes", size_of::<u32>());
    println!("Box<List>: {} bytes", size_of::<Box<List>>());
    println!("List:      {} bytes", size_of::<List>());
    let list = List::Node(7, Box::new(List::Node(3, Box::new(List::Empty))));
    println!("sum:       {}", sum(&list));
}
~~~

~~~bash
bash drills/run.sh drills/box_size.rs
~~~

<!-- run: bash drills/run.sh drills/box_size.rs | grep -qx 'sum:       10' -->

~~~text
u32:       4 bytes
Box<List>: 8 bytes
List:      16 bytes
sum:       10
~~~

A `List` is now 16 bytes, the number and the pointer plus some padding, however long the list is. `Box::new(value)` moves the value to the heap. The `Box` is its owner, so dropping the head of the list drops every node after it, in a chain. In `sum`, `tail` is a `&Box<List>`, and Rust lets you pass it where a `&List` is expected: a `Box` behaves like a reference to what it holds.

Add the list to `src/sharing.rs`. This is the whole file so far:

<!-- file: src/sharing.rs -->
~~~rust
pub fn longer<'a>(first: &'a str, second: &'a str) -> &'a str {
    if first.len() >= second.len() {
        first
    } else {
        second
    }
}

pub enum List {
    Empty,
    Node(u32, Box<List>),
}

impl List {
    pub fn prepend(self, value: u32) -> Self {
        Self::Node(value, Box::new(self))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn view_borrows_an_input() {
        let a = String::from("resize");
        let b = String::from("job");
        assert_eq!(longer(&a, &b), "resize");
    }

    #[test]
    fn a_box_makes_the_recursive_variant_fixed_size() {
        let list = List::Empty.prepend(3).prepend(7);
        let List::Node(head, tail) = list else {
            panic!("expected a node");
        };
        assert_eq!(head, 7);
        assert!(matches!(*tail, List::Node(3, _)));
    }
}
~~~

- `pub fn prepend(self, value: u32) -> Self` takes the list **by value** (`self`, not `&self`), so it moves the old list into the new node's `Box`. `Self` means "the type this `impl` is for", here `List`.
- `let List::Node(head, tail) = list else { panic!(...) };` is **let-else**: it destructures if the pattern matches, and otherwise runs the `else` block, which must leave the function (here, by panicking).
- `*tail` dereferences the `Box` to reach the `List` inside, so `matches!` can check its variant.

~~~bash
cargo test sharing
~~~

<!-- run: cargo test --quiet sharing 2>&1 | grep -q '2 passed' -->

~~~text
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 8 filtered out; finished in 0.00s
~~~

### Step 5: Rc, for several owners

Some data has no natural single owner: a label shared by many report rows, a configuration read by several components. **`Rc<T>`** ("reference counted") puts the value on the heap next to a count of its owners. `Rc::clone` doesn't copy the value: it adds one to the count and hands you another pointer to the same thing. Dropping a handle subtracts one, and the value is freed when the count reaches zero. Create `drills/rc_counts.rs`:

<!-- file: drills/rc_counts.rs -->
~~~rust
use std::rc::Rc;

fn main() {
    let first: Rc<str> = Rc::from("thumbnail");
    println!("one handle:    count {}", Rc::strong_count(&first));
    let second = Rc::clone(&first);
    println!("after clone:   count {}", Rc::strong_count(&first));
    println!("same text?     {}", Rc::ptr_eq(&first, &second));
    drop(first);
    println!("after a drop:  count {}, text {second}", Rc::strong_count(&second));
}
~~~

~~~bash
bash drills/run.sh drills/rc_counts.rs
~~~

<!-- run: bash drills/run.sh drills/rc_counts.rs | grep -qx 'after a drop:  count 1, text thumbnail' -->

~~~text
one handle:    count 1
after clone:   count 2
same text?     true
after a drop:  count 1, text thumbnail
~~~

- `Rc<str>` holds the text itself in the shared allocation, with no separate `String` buffer.
- `drop(first)` drops a value early, by moving it into a function that does nothing. The text survives, because `second` still owns it.
- `Rc::ptr_eq` checks that two handles point at the same allocation.

`Rc` values are read-only: if several owners could change the value, you'd have the aliasing problem from lesson 02 back again. `Rc` is also for one thread only. Its count isn't updated atomically, so the compiler refuses to send one to another thread. Core 05 shows that error, and `Arc`, the thread-safe version.

**Your turn.** Add `shared_labels(label: String) -> (Rc<str>, Rc<str>)` to `src/sharing.rs`, returning two handles to the same text, and a test that checks they share one allocation, that the count is 2, and that dropping one leaves the other usable with a count of 1. `(A, B)` is a **tuple** type: two values returned together, which the caller can take apart with `let (a, b) = ...`.

<details>
<summary>Hint</summary>

`Rc::from(label)` turns a `String` into an `Rc<str>`, moving its text into the shared allocation. Annotate the type, `let first: Rc<str> = ...`, so `from` knows what to build. Return `(first, second)`.

</details>

<details>
<summary>The answer</summary>

The whole file:

<!-- file: src/sharing.rs -->
~~~rust
use std::rc::Rc;

pub fn longer<'a>(first: &'a str, second: &'a str) -> &'a str {
    if first.len() >= second.len() {
        first
    } else {
        second
    }
}

pub fn shared_labels(label: String) -> (Rc<str>, Rc<str>) {
    let first: Rc<str> = Rc::from(label);
    let second = Rc::clone(&first);
    (first, second)
}

pub enum List {
    Empty,
    Node(u32, Box<List>),
}

impl List {
    pub fn prepend(self, value: u32) -> Self {
        Self::Node(value, Box::new(self))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn view_borrows_an_input() {
        let a = String::from("resize");
        let b = String::from("job");
        assert_eq!(longer(&a, &b), "resize");
    }

    #[test]
    fn cloning_rc_shares_one_allocation() {
        let (a, b) = shared_labels(String::from("thumbnail"));
        assert!(Rc::ptr_eq(&a, &b));
        assert_eq!(Rc::strong_count(&a), 2);
        drop(a);
        assert_eq!(b.as_ref(), "thumbnail");
        assert_eq!(Rc::strong_count(&b), 1);
    }

    #[test]
    fn a_box_makes_the_recursive_variant_fixed_size() {
        let list = List::Empty.prepend(3).prepend(7);
        let List::Node(head, tail) = list else {
            panic!("expected a node");
        };
        assert_eq!(head, 7);
        assert!(matches!(*tail, List::Node(3, _)));
    }
}
~~~

</details>

~~~bash
cargo test sharing
~~~

<!-- run: cargo test --quiet sharing 2>&1 | grep -q '3 passed' -->

~~~text
running 3 tests
test sharing::tests::a_box_makes_the_recursive_variant_fixed_size ... ok
test sharing::tests::cloning_rc_shares_one_allocation ... ok
test sharing::tests::view_borrows_an_input ... ok

test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 8 filtered out; finished in 0.00s
~~~

### Step 6: Draw who owns what

Before the checks, draw two pictures on paper. They're the self-check for this lesson, and the habit is worth more than the code.

1. After `let list = List::Empty.prepend(3).prepend(7);`: one box per allocation, an arrow for each `Box`, and which variable owns the head. Then mark the order in which nodes are freed when `list` is dropped.
2. After `let (a, b) = shared_labels(String::from("thumbnail"));`: two handles, one allocation holding the count and the text. Mark what changes at `drop(a)`, and what is freed when `b` goes out of scope.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. Write `fn first_of<'a>(items: &'a [String]) -> &'a str`, returning the first item or `""` for an empty slice. Do you need to write `'a`, or would elision handle it?
2. Fix `drills/dangling.rs` by returning an owned `String`, and explain why writing `'static` on the original couldn't make the borrow valid.
3. Why does `prepend` take `self` and not `&self`?

<details>
<summary>Answers</summary>

1. Elision handles it, because there's exactly one input reference, so `fn first_of(items: &[String]) -> &str` compiles too. The body: `items.first().map(|s| s.as_str()).unwrap_or("")`. The `""` literal is `'static`, which lives long enough for any `'a`.
2. `'static` says "valid for the whole program", but `label` is freed when the function returns. Annotations describe how long borrows are valid; they can't change when an owner drops its value. Returning `String` moves ownership to the caller instead.
3. The new node has to **own** the old list inside its `Box`. Taking `&self` would only borrow the old list, and you can't put a borrow into a `Box` that must own its contents.

</details>

This proves you can tell when a returned borrow needs a lifetime, and when a value needs a `Box` or an `Rc` instead of a borrow. You'll use it next lesson: `klog`'s decoder is `fn decode(input: &[u8]) -> Result<(&[u8], usize), RecordError>`, and with one input reference, elision ties the returned payload to `input`. It doesn't cover borrows **stored inside structs** (`struct Record<'a> { payload: &'a [u8] }`), which follow the same rules; `klog` doesn't need them.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `missing lifetime specifier` (E0106) | A returned reference with more than one input reference | Add `<'a>` and say which inputs the result borrows from |
| `` `x` does not live long enough `` (E0597) | A borrow is used after its owner's scope ends | Keep the owner alive longer, or return an owned value |
| `cannot return reference to local variable` (E0515) | Returning a borrow of something the function owns | Return the owned value (`String`, `Vec<u8>`) |
| `recursive type ... has infinite size` (E0072) | A type contains itself directly | Put the recursive field in a `Box` |
| `cannot move out of an Rc` / can't change what an `Rc` holds | `Rc` gives shared, read-only access | Clone the data out, or rethink who owns it |
| `` `Rc<...>` cannot be sent between threads safely `` | `Rc` is single-threaded | Use `Arc` (Core 05) |

Read more: [The Rust Programming Language](https://doc.rust-lang.org/book/), chapters [10.3 Validating references with lifetimes](https://doc.rust-lang.org/book/ch10-03-lifetime-syntax.html), [15.1 Box](https://doc.rust-lang.org/book/ch15-01-box.html) and [15.4 Rc](https://doc.rust-lang.org/book/ch15-04-rc.html).
