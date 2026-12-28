# 05 One byte too many

## The problem

Until now, a bug in your lab was a panic. That's loud, and Rust makes it so. In C, the same mistake often says nothing at all. The program writes one byte too many, prints a page that looks fine, and ends with exit code 0.

About 70 % of the serious holes in Chrome and in Microsoft's products were mistakes with memory, year after year. Those teams are good. So the question isn't who is careful enough. It's: which tool notices what a careful person has missed, and which one doesn't?

## The mental model

- **Memory has no walls.** C knows where your array begins. It doesn't check where it ends. What's behind it belongs to something else, and that's what changes.
- **There are two kinds of help.** *Protections* are in the program that you ship. They're cheap, and they end it when something is already wrong. *Sanitizers* are in the program that you test. They cost time and memory, and tell you the line.
- **A protection isn't a repair.** It turns "somebody changes your data" into "the program ends". That's much better, and it's still an outage.
- **No tool sees everything.** Each one watches one thing: the end of an object, a value on the stack, the size of a copy. Between them, there are gaps, and you'll find one today.

## The pattern

Ship with protections. Test with sanitizers. Repair the cause. And where you can, use a language in which the mistake can't be written.

## Build it

### Step 1. A little C

Your status page shows the last eight jobs, and one that's pinned to the top. Somebody wrote it in C, long ago:

<!-- file: recent/recent.h -->
~~~c
// The last jobs, for the status page.
#ifndef RECENT_H
#define RECENT_H
#include <stdio.h>

enum { MOST = 8 };

struct job {
    char name[16];
    int failed;
};

struct recent {
    struct job **jobs; // MOST places, the first `count` are in use
    int count;
    struct job *pinned; // stays at the top of the page
};

int recent_open(struct recent *r);
void recent_close(struct recent *r);
int recent_add(struct recent *r, const char *name);
int recent_remove(struct recent *r, int at);
int recent_pin(struct recent *r, int at);
int recent_fail(struct recent *r, int at);
void recent_show(const struct recent *r, FILE *out);
int recent_command(struct recent *r, const char *line, FILE *out);

#endif
~~~

There are four mistakes in the next file. Look for them before you read on, and write down the lines:

<!-- file: recent/recent.c -->
~~~c
#include "recent.h"

#include <stdlib.h>
#include <string.h>

int recent_open(struct recent *r) {
    r->jobs = calloc(MOST, sizeof *r->jobs);
    r->count = 0;
    r->pinned = NULL;
    return r->jobs == NULL ? -1 : 0;
}

void recent_close(struct recent *r) {
    for (int i = 0; i < r->count; i++)
        free(r->jobs[i]);
    free(r->jobs);
}

int recent_add(struct recent *r, const char *name) {
    if (r->count > MOST)
        return -1;
    struct job *job = calloc(1, sizeof *job);
    if (job == NULL)
        return -1;
    strcpy(job->name, name);
    r->jobs[r->count++] = job;
    return 0;
}

int recent_remove(struct recent *r, int at) {
    if (at < 0 || at >= r->count)
        return -1;
    free(r->jobs[at]);
    r->count--;
    memmove(&r->jobs[at], &r->jobs[at + 1], (size_t)(r->count - at) * sizeof *r->jobs);
    return 0;
}

int recent_pin(struct recent *r, int at) {
    if (at < 0 || at >= r->count)
        return -1;
    r->pinned = r->jobs[at];
    return 0;
}

int recent_fail(struct recent *r, int at) {
    if (at < 0 || at >= r->count)
        return -1;
    r->jobs[at]->failed = 1;
    return 0;
}

static void show(const struct job *job, const char *mark, FILE *out) {
    char line[24];
    sprintf(line, "%s%s%s", mark, job->name, job->failed ? " !" : "");
    fprintf(out, "%s\n", line);
}

void recent_show(const struct recent *r, FILE *out) {
    if (r->pinned != NULL)
        show(r->pinned, "pinned: ", out);
    for (int i = 0; i < r->count; i++)
        show(r->jobs[i], "  ", out);
}

// "+name" adds a job, "-2" removes one, "!2" pins one, "x2" failed, "?" shows them all.
int recent_command(struct recent *r, const char *line, FILE *out) {
    switch (line[0]) {
    case '+':
        return recent_add(r, line + 1);
    case '-':
        return recent_remove(r, atoi(line + 1));
    case '!':
        return recent_pin(r, atoi(line + 1));
    case 'x':
        return recent_fail(r, atoi(line + 1));
    case '?':
        recent_show(r, out);
        return 0;
    default:
        return -1;
    }
}
~~~

<!-- file: recent/main.c -->
~~~c
#include "recent.h"

#include <string.h>

int main(void) {
    struct recent r;
    if (recent_open(&r) != 0)
        return 1;
    char line[128];
    while (fgets(line, sizeof line, stdin) != NULL) {
        line[strcspn(line, "\n")] = '\0';
        if (recent_command(&r, line, stdout) != 0)
            printf("refused: %s\n", line);
    }
    recent_close(&r);
    return 0;
}
~~~

Build it three times: with every protection *off*, with the ones that you'd ship, and with the sanitizers for testing.

<!-- file: recent/build.sh -->
~~~bash
#!/usr/bin/env bash
# build.sh: the same program three times: bin/bare, bin/guarded and bin/checked.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
code=(-std=c17 -Wall -Wextra recent.c main.c)
off=(-O2 -U_FORTIFY_SOURCE -fno-stack-protector -fcf-protection=none -no-pie -Wl,-z,norelro)
on=(-O2 -U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=3 -fstack-protector-strong -fstack-clash-protection
    -fcf-protection -fPIE -pie -Wl,-z,relro,-z,now,-z,noexecstack)
check=(-O1 -g -U_FORTIFY_SOURCE -fsanitize=address,undefined -fno-sanitize-recover=all)
gcc "${off[@]}" "${code[@]}" -o bin/bare
gcc "${on[@]}" "${code[@]}" -o bin/guarded
gcc "${check[@]}" "${code[@]}" -o bin/checked
gcc "${check[@]}" -std=c17 -Wall -Wextra recent.c hunt.c -o bin/hunt
~~~

`hunt.c` is for later. It's lesson 03's idea in C: it makes random *commands*, and not random bytes.

<!-- file: recent/hunt.c -->
~~~c
// hunt RUNS SEED: random commands, one page after the other. The last ones are printed when the program is stopped.
#include "recent.h"

#include <sanitizer/asan_interface.h>
#include <stdlib.h>
#include <string.h>

static char said[4096]; // the commands of this run

static void tell(void) {
    fprintf(stderr, "the commands were:\n%s", said);
}

int main(int argc, char **argv) {
    if (argc != 3)
        return 2;
    long runs = atol(argv[1]);
    srand((unsigned)atoi(argv[2]));
    __asan_set_death_callback(tell);
    FILE *nowhere = fopen("/dev/null", "w");
    if (nowhere == NULL)
        return 1;
    for (long run = 1; run <= runs; run++) {
        struct recent r;
        if (recent_open(&r) != 0)
            return 1;
        said[0] = '\0';
        for (int i = rand() % 24; i >= 0; i--) {
            char line[64];
            switch (rand() % 6) {
            case 0:
            case 1:
                sprintf(line, "+%.*s", rand() % 24, "abcdefghijklmnopqrstuvwxyz");
                break;
            case 2:
                strcpy(line, "?");
                break;
            default:
                sprintf(line, "%c%d", "-!x"[rand() % 3], rand() % 10 - 1);
            }
            strcat(strcat(said, line), "\n");
            recent_command(&r, line, nowhere);
        }
        recent_close(&r);
    }
    printf("%ld runs, nothing found\n", runs);
    return 0;
}
~~~

<!-- run: chmod +x recent/*.sh && recent/build.sh 2>&1 | grep 'warning:' | sort -u && mkdir -p recent/in && printf '+mail\n+invoice\n!0\nx1\n?\n' > recent/in/fine && recent/bin/bare < recent/in/fine -->

~~~bash
chmod +x recent/*.sh
recent/build.sh 2>&1 | grep 'warning:' | sort -u
mkdir -p recent/in
printf '+mail\n+invoice\n!0\nx1\n?\n' > recent/in/fine
recent/bin/bare < recent/in/fine
~~~

~~~text
$ chmod +x recent/*.sh
$ recent/build.sh 2>&1 | grep 'warning:' | sort -u
recent.c:55:24: warning: ‘%s’ directive writing up to 2 bytes into a region of size between 1 and 16 [-Wformat-overflow=]
$ mkdir -p recent/in
$ printf '+mail\n+invoice\n!0\nx1\n?\n' > recent/in/fine
$ recent/bin/bare < recent/in/fine
pinned: mail
  mail
  invoice !
~~~

It works. And the compiler has already found one of the four! Did you read the warning, or did you scroll past it? In a real build, there are hundreds, and nobody does. That's what `-Werror` is for.

### Step 2. Four quiet inputs

<!-- run: printf '+a-name-of-17-char\n?\n' > recent/in/long-name && printf '+fifteen-letters\nx0\n!0\n?\n' > recent/in/long-line && (for i in 1 2 3 4 5 6 7 8 9; do echo "+job$i"; done; echo '?') > recent/in/nine && printf '+mail\n!0\n-0\n+invoice\n?\n' > recent/in/pinned-and-gone && for input in long-name long-line nine pinned-and-gone; do echo "== $input"; recent/bin/bare < recent/in/$input | cat -v; done -->

~~~bash
printf '+a-name-of-17-char\n?\n' > recent/in/long-name
printf '+fifteen-letters\nx0\n!0\n?\n' > recent/in/long-line
(for i in 1 2 3 4 5 6 7 8 9; do echo "+job$i"; done; echo '?') > recent/in/nine
printf '+mail\n!0\n-0\n+invoice\n?\n' > recent/in/pinned-and-gone
for input in long-name long-line nine pinned-and-gone; do echo "== $input"; recent/bin/bare < recent/in/$input | cat -v; done
~~~

~~~text
$ printf '+a-name-of-17-char\n?\n' > recent/in/long-name
$ printf '+fifteen-letters\nx0\n!0\n?\n' > recent/in/long-line
$ (for i in 1 2 3 4 5 6 7 8 9; do echo "+job$i"; done; echo '?') > recent/in/nine
$ printf '+mail\n!0\n-0\n+invoice\n?\n' > recent/in/pinned-and-gone
$ for input in long-name long-line nine pinned-and-gone; do echo "== $input"; recent/bin/bare < recent/in/$input | cat -v; done
== long-name
  a-name-of-17-char !
== long-line
pinned: fifteen-letters !
  fifteen-letters !
== nine
  job1
  job2
  job3
  job4
  job5
  job6
  job7
  job8
  job9
== pinned-and-gone
pinned: M-yM-T^A
  invoice
~~~

Nothing has crashed. Read the pages again:

- **long-name:** the job has a `!`, so it has failed. Nobody said so. The name has 17 letters and its place has 16, so the last ones have landed in the next field, `failed`. If that field were called `paid` or `admin`, then a customer could set it with a long name.
- **long-line:** looks right. The line needs 26 bytes, and `line` has 24. Two bytes on the stack belong to somebody else.
- **nine:** the list has eight places.
- **pinned-and-gone:** the pinned job was removed, its memory was given back, and the page still reads it. What you see there is whatever is in that memory now. Today it's rubbish. On another day, it's a piece of another customer's job.

### Step 3. Who notices?

<!-- file: recent/compare.sh -->
~~~bash
#!/usr/bin/env bash
# compare.sh: what does each build do with each input?
cd "$(dirname "$0")" || exit 1
printf '%-18s%-20s%-20s%s\n' input bare guarded checked
for input in in/*; do
    printf '%-18s' "${input#in/}"
    for build in bare guarded checked; do
        said=$( (timeout 10 "bin/$build" < "$input") 2>&1 | tr -d '\0')
        case $said in
        *AddressSanitizer:*) word=$(sed -n 's/.*AddressSanitizer: \([a-z-]*\).*/\1/p' <<< "$said" | head -n 1) ;;
        *"runtime error"*) word=undefined ;;
        *"buffer overflow detected"*) word=stopped ;;
        *"stack smashing"*) word=stopped ;;
        *malloc* | *free\(\)*) word="broken heap" ;;
        *) word=- ;;
        esac
        printf '%-20s' "$word"
    done
    echo
done | sed 's/ *$//'
~~~

<!-- run: chmod +x recent/compare.sh && recent/compare.sh -->

~~~bash
chmod +x recent/compare.sh
recent/compare.sh
~~~

~~~text
$ chmod +x recent/compare.sh
$ recent/compare.sh
input             bare                guarded             checked
fine              -                   -                   -
long-line         -                   stopped             stack-buffer-overflow
long-name         -                   stopped             -
nine              -                   -                   heap-buffer-overflow
pinned-and-gone   -                   -                   heap-use-after-free
~~~

Take your time with this table. It's the lesson.

- **`bare` notices nothing.** Exit code 0, four times.
- **`guarded` stops two.** `_FORTIFY_SOURCE` knows how large `name` and `line` are, and checks the copies of `strcpy` and `sprintf`. It has nothing to say about `r->jobs[r->count++] = job`, because no copying function is called there.
- **`checked` stops three, but not the first one.** AddressSanitizer puts poisoned ground *around* each object. `name` and `failed` are in the *same* object, so there's no poisoned ground between them.

So if you only test with ASan, you miss the mistake that would've been the easiest one to use. If you only ship with protections, you miss the other two. You need both.

And ASan tells you much more than "stopped":

<!-- run: recent/bin/checked < recent/in/pinned-and-gone 2>&1 | grep -E 'ERROR|READ|WRITE|freed by|allocated by|#[0-9]+ .* in recent_' | sed -E 's/0x[0-9a-f]+/0x…/g; s/==[0-9]+==//; s| /[^ ]*/recent/| |' -->

~~~bash
recent/bin/checked < recent/in/pinned-and-gone 2>&1 | grep -E 'ERROR|READ|WRITE|freed by|allocated by|#[0-9]+ .* in recent_' | sed -E 's/0x[0-9a-f]+/0x…/g; s/==[0-9]+==//; s| /[^ ]*/recent/| |'
~~~

~~~text
$ recent/bin/checked < recent/in/pinned-and-gone 2>&1 | grep -E 'ERROR|READ|WRITE|freed by|allocated by|#[0-9]+ .* in recent_' | sed -E 's/0x[0-9a-f]+/0x…/g; s/==[0-9]+==//; s| /[^ ]*/recent/| |'
ERROR: AddressSanitizer: heap-use-after-free on address 0x… at pc 0x… bp 0x… sp 0x…
READ of size 4 at 0x… thread T0
    #1 0x… in recent_show recent.c:61
    #2 0x… in recent_command recent.c:78
freed by thread T0 here:
    #1 0x… in recent_remove recent.c:33
previously allocated by thread T0 here:
    #1 0x… in recent_add recent.c:22
~~~

Three stories: where it was read, where it was given back, and where it came from. With these three lines you don't need a debugger.

### Step 4. What's in your files?

What `guarded` carries can be read from the program's file. So you can also check programs that you didn't build:

<!-- file: recent/protections.sh -->
~~~bash
#!/usr/bin/env bash
# protections.sh PROGRAM...: which protections does a program carry? It's all written in the file.
printf '%-22s%-10s%-10s%-10s%-10s%s\n' program moves no-exec read-only canary fortify
yes_no() { if "$@" > /dev/null; then echo yes; else echo -; fi; }
for program in "$@"; do
    head=$(readelf -hW "$program") parts=$(readelf -lW "$program") dynamic=$(readelf -dW "$program") names=$(readelf -sW --dyn-syms "$program")
    printf '%-22s%-10s%-10s%-10s%-10s%s\n' "$program" \
        "$(yes_no grep 'Type: *DYN' <<< "$head")" \
        "$(yes_no grep 'GNU_STACK.* RW ' <<< "$parts")" \
        "$(yes_no grep -E 'BIND_NOW|FLAGS_1.*NOW' <<< "$dynamic")" \
        "$(yes_no grep '__stack_chk_fail' <<< "$names")" \
        "$(yes_no grep '_chk@' <<< "$names")"
done
~~~

<!-- run: chmod +x recent/protections.sh && cargo build -q --release -p triage && recent/protections.sh recent/bin/bare recent/bin/guarded /usr/bin/sort target/release/triage -->

~~~bash
chmod +x recent/protections.sh
cargo build -q --release -p triage
recent/protections.sh recent/bin/bare recent/bin/guarded /usr/bin/sort target/release/triage
~~~

~~~text
$ chmod +x recent/protections.sh
$ cargo build -q --release -p triage
$ recent/protections.sh recent/bin/bare recent/bin/guarded /usr/bin/sort target/release/triage
program               moves     no-exec   read-only canary    fortify
recent/bin/bare       -         yes       -         -         -
recent/bin/guarded    yes       yes       yes       yes       yes
/usr/bin/sort         yes       yes       yes       yes       yes
target/release/triage yes       yes       yes       -         -
~~~

| Protection | What it does | What it doesn't do |
|---|---|---|
| **moves** (PIE, with the kernel's ASLR) | The program is at another address each time, so nobody knows in advance where anything is | Help once an address has leaked, as on the page in step 2 |
| **no-exec** (NX) | Memory that holds data can't be run as code | Stop anybody from using code that's already there |
| **read-only** (full RELRO) | The table with the addresses of library functions can't be changed after the start | Protect your own tables of functions |
| **canary** | A random number on the stack, checked before a function returns | See a write that jumps over it, or anything outside of the stack |
| **fortify** | Copies are checked where the compiler knows the size | See your own loops and assignments |

Your distribution builds everything like this. Your own program gets what's in *your* build file. The Rust program has no canary and no fortify, and it doesn't need them as much: each index is checked, unless you write `unsafe`.

### Step 5. Repair the causes

First, let the machine have a go at it, without telling it anything:

~~~bash
recent/bin/hunt 1000000 2 2>&1 | grep -E 'ERROR|commands|^[-+!x?]' | sed -E 's/0x[0-9a-f]+/0x…/g; s/==[0-9]+==//'
~~~

~~~text
$ recent/bin/hunt 1000000 2 2>&1 | grep -E 'ERROR|commands|^[-+!x?]' | sed -E 's/0x[0-9a-f]+/0x…/g; s/==[0-9]+==//'
ERROR: AddressSanitizer: heap-buffer-overflow on address 0x… at pc 0x… bp 0x… sp 0x…
the commands were:
+abcdefghijklmnopqrst
~~~

It ends at the first one, so you'd repair, and start it again. You already know all four:

<!-- edit: recent/recent.c -->
~~~c
    if (r->count > MOST)
~~~
~~~c
    if (r->count >= MOST || strlen(name) >= sizeof((struct job *)0)->name)
~~~

<!-- edit: recent/recent.c -->
~~~c
    free(r->jobs[at]);
    r->count--;
~~~
~~~c
    if (r->pinned == r->jobs[at])
        r->pinned = NULL;
    free(r->jobs[at]);
    r->count--;
~~~

<!-- edit: recent/recent.c -->
~~~c
    char line[24];
    sprintf(line, "%s%s%s", mark, job->name, job->failed ? " !" : "");
    fprintf(out, "%s\n", line);
~~~
~~~c
    fprintf(out, "%s%s%s\n", mark, job->name, job->failed ? " !" : "");
~~~

Look at the last one. You could've made `line` larger. But the best buffer is the one that you don't need.

The long name is *refused*, and not cut. If you cut it, then two names may become the same one, and you have a new problem.

Now the test. It says what each input should give, and tries it with both builds, because each sees what the other one can't:

<!-- file: recent/test.sh -->
~~~bash
#!/usr/bin/env bash
# test.sh: every input in in/ has to give what's in want/, with the protections and with the checks.
set -euo pipefail
cd "$(dirname "$0")"
./build.sh
for input in in/*; do
    for build in guarded checked; do
        "bin/$build" < "$input" 2>&1 | diff "want/${input#in/}" - || { echo "$build: $input is wrong"; exit 1; }
    done
done
bin/hunt 200000 "${1:-1}"
~~~

<!-- run: mkdir -p recent/want && printf 'pinned: mail\n  mail\n  invoice !\n' > recent/want/fine && printf 'pinned: fifteen-letters !\n  fifteen-letters !\n' > recent/want/long-line && printf 'refused: +a-name-of-17-char\n' > recent/want/long-name && (echo 'refused: +job9'; for i in 1 2 3 4 5 6 7 8; do echo "  job$i"; done) > recent/want/nine && printf '  invoice\n' > recent/want/pinned-and-gone && chmod +x recent/test.sh && recent/test.sh && recent/compare.sh -->

~~~bash
mkdir -p recent/want
printf 'pinned: mail\n  mail\n  invoice !\n' > recent/want/fine
printf 'pinned: fifteen-letters !\n  fifteen-letters !\n' > recent/want/long-line
printf 'refused: +a-name-of-17-char\n' > recent/want/long-name
(echo 'refused: +job9'; for i in 1 2 3 4 5 6 7 8; do echo "  job$i"; done) > recent/want/nine
printf '  invoice\n' > recent/want/pinned-and-gone
chmod +x recent/test.sh
recent/test.sh
recent/compare.sh
~~~

~~~text
$ mkdir -p recent/want
$ printf 'pinned: mail\n  mail\n  invoice !\n' > recent/want/fine
$ printf 'pinned: fifteen-letters !\n  fifteen-letters !\n' > recent/want/long-line
$ printf 'refused: +a-name-of-17-char\n' > recent/want/long-name
$ (echo 'refused: +job9'; for i in 1 2 3 4 5 6 7 8; do echo "  job$i"; done) > recent/want/nine
$ printf '  invoice\n' > recent/want/pinned-and-gone
$ chmod +x recent/test.sh
$ recent/test.sh
200000 runs, nothing found
$ recent/compare.sh
input             bare                guarded             checked
fine              -                   -                   -
long-line         -                   -                   -
long-name         -                   -                   -
nine              -                   -                   -
pinned-and-gone   -                   -                   -
~~~

### Step 6. "It's in Rust now, so it's safe"

A colleague has had enough and writes it again. The compiler didn't let them keep a reference to the pinned job, so they found a way around it:

<!-- file: pins/Cargo.toml -->
~~~toml
[package]
name = "pins"
version = "0.1.0"
edition = "2024"
~~~

<!-- file: pins/src/lib.rs -->
~~~rust
//! The last jobs, for the status page. Now in Rust, so it's safe.

pub struct Recent {
    jobs: Vec<String>,
    pinned: Option<*const String>,
}

impl Recent {
    pub fn new() -> Self {
        Self { jobs: Vec::new(), pinned: None }
    }

    pub fn add(&mut self, name: &str) {
        self.jobs.push(name.to_owned());
    }

    pub fn pin(&mut self, at: usize) {
        self.pinned = self.jobs.get(at).map(|job| job as *const String);
    }

    pub fn remove(&mut self, at: usize) {
        if at < self.jobs.len() {
            self.jobs.remove(at);
        }
    }

    pub fn pinned(&self) -> Option<&str> {
        // SAFETY: the pointer comes from our own list, and we still have the list.
        self.pinned.map(|job| unsafe { (*job).as_str() })
    }
}

impl Default for Recent {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_can_be_pinned() {
        let mut recent = Recent::new();
        recent.add("mail");
        recent.add("invoice");
        recent.pin(1);
        assert_eq!(recent.pinned(), Some("invoice"));
    }

    #[test]
    fn the_pin_stays_when_jobs_come() {
        let mut recent = Recent::new();
        recent.add("mail");
        recent.pin(0);
        recent.add("invoice");
        assert_eq!(recent.pinned(), Some("mail"));
    }
}
~~~

<!-- edit: Cargo.toml -->
~~~toml
members = ["intake", "fuzzer", "versus", "triage"]
~~~
~~~toml
members = ["intake", "fuzzer", "versus", "triage", "pins"]
~~~

<!-- run: cargo test -q -p pins --lib -->

~~~bash
cargo test -q -p pins --lib
~~~

~~~text
$ cargo test -q -p pins --lib

running 2 tests
..
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

In [Rust for systems](../../../../2-core/05-rust-for-systems/lessons/07-verify-the-systems-code.md) you've used Miri, which checks each step of `unsafe` code. Ask it:

~~~bash
cargo +nightly-2026-03-25 miri test -q -p pins --lib
~~~

~~~text
$ cargo +nightly-2026-03-25 miri test -q -p pins --lib

running 2 tests
..
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.22s
~~~

Miri is happy, and the code is wrong! **Miri judges what runs, and not what could run.** Nobody has tested what happens when a job goes. The comment after `SAFETY` is where you should've looked: "we still have the list" is true, but the pointer doesn't point to the list. It points to a place *in* it, and the list moves its jobs. Write the two tests that are missing:

<!-- edit: pins/src/lib.rs -->
~~~rust
        assert_eq!(recent.pinned(), Some("mail"));
    }
~~~
~~~rust
        assert_eq!(recent.pinned(), Some("mail"));
    }

    #[test]
    fn the_pin_stays_when_a_job_goes() {
        let mut recent = Recent::new();
        recent.add("mail");
        recent.add("invoice");
        recent.pin(1);
        recent.remove(0);
        assert_eq!(recent.pinned(), Some("invoice"));
        recent.add("picture");
        assert_eq!(recent.pinned(), Some("invoice"));
    }

    #[test]
    fn a_job_that_goes_takes_its_pin_with_it() {
        let mut recent = Recent::new();
        recent.add("mail");
        recent.pin(0);
        recent.remove(0);
        assert_eq!(recent.pinned(), None);
    }
~~~

~~~bash
cargo test -q -p pins --lib the_pin 2>&1 | grep -E 'FAILED|left|right:'
cargo +nightly-2026-03-25 miri test -q -p pins --lib a_job_that_goes 2>&1 | grep -E '^ *(.*error: U|help: alloc|--> pins)'
~~~

~~~text
$ cargo test -q -p pins --lib the_pin 2>&1 | grep -E 'FAILED|left|right:'
tests::the_pin_stays_when_a_job_goes --- FAILED
assertion `left == right` failed
  left: Some("picture")
 right: Some("invoice")
test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s
$ cargo +nightly-2026-03-25 miri test -q -p pins --lib a_job_that_goes 2>&1 | grep -E '^ *(.*error: U|help: alloc|--> pins)'
error: Undefined Behavior: pointer not dereferenceable: alloc41108 has been freed, so this pointer is dangling
help: alloc41108 was allocated here:
    --> pins/src/lib.rs:14:24
help: alloc41108 was deallocated here:
    --> pins/src/lib.rs:23:33
~~~

The first test shows what a customer would see: they've pinned `invoice`, and the page shows `picture`. The program didn't crash. The second one shows Miri's answer, now that the code runs: a pointer to something that's been given back.

The repair isn't a better pointer. It's a number, and a rule for when jobs move. Then `unsafe` isn't needed, and the first line makes sure that nobody brings it back:

<!-- edit: pins/src/lib.rs -->
~~~rust
//! The last jobs, for the status page. Now in Rust, so it's safe.
~~~
~~~rust
//! The last jobs, for the status page.
#![forbid(unsafe_code)]
~~~

<!-- edit: pins/src/lib.rs -->
~~~rust
    pinned: Option<*const String>,
~~~
~~~rust
    pinned: Option<usize>,
~~~

<!-- edit: pins/src/lib.rs -->
~~~rust
        self.pinned = self.jobs.get(at).map(|job| job as *const String);
~~~
~~~rust
        self.pinned = (at < self.jobs.len()).then_some(at);
~~~

<!-- edit: pins/src/lib.rs -->
~~~rust
            self.jobs.remove(at);
        }
~~~
~~~rust
            self.jobs.remove(at);
            self.pinned = self.pinned.filter(|&pin| pin != at).map(|pin| if pin > at { pin - 1 } else { pin });
        }
~~~

<!-- edit: pins/src/lib.rs -->
~~~rust
        // SAFETY: the pointer comes from our own list, and we still have the list.
        self.pinned.map(|job| unsafe { (*job).as_str() })
~~~
~~~rust
        self.pinned.map(|at| self.jobs[at].as_str())
~~~

<!-- run: cargo test -q -p pins --lib -->

~~~bash
cargo test -q -p pins --lib
~~~

~~~text
$ cargo test -q -p pins --lib

running 4 tests
....
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

Could you still get the rule wrong? Yes. Then the page shows the wrong job, or the program panics. But nobody reads memory that isn't theirs. That's the difference that a language can make.

## Break it

How good is the hunt at finding the *first* mistake? Put it back in a copy, and let the names have at most 18 letters:

<!-- run: rm -rf /tmp/gap && cp -r recent /tmp/gap && sed -i 's/ || strlen(name) >= sizeof((struct job \*)0)->name//' /tmp/gap/recent.c && sed -i 's/rand() % 24, "abc/rand() % 19, "abc/' /tmp/gap/hunt.c && /tmp/gap/build.sh && /tmp/gap/bin/hunt 1000000 1 && /tmp/gap/compare.sh -->

~~~bash
rm -rf /tmp/gap && cp -r recent /tmp/gap
sed -i 's/ || strlen(name) >= sizeof((struct job \*)0)->name//' /tmp/gap/recent.c
sed -i 's/rand() % 24, "abc/rand() % 19, "abc/' /tmp/gap/hunt.c
/tmp/gap/build.sh
/tmp/gap/bin/hunt 1000000 1
/tmp/gap/compare.sh
~~~

~~~text
$ rm -rf /tmp/gap && cp -r recent /tmp/gap
$ sed -i 's/ || strlen(name) >= sizeof((struct job \*)0)->name//' /tmp/gap/recent.c
$ sed -i 's/rand() % 24, "abc/rand() % 19, "abc/' /tmp/gap/hunt.c
$ /tmp/gap/build.sh
$ /tmp/gap/bin/hunt 1000000 1
1000000 runs, nothing found
$ /tmp/gap/compare.sh
input             bare                guarded             checked
fine              -                   -                   -
long-line         -                   -                   -
long-name         -                   stopped             -
nine              -                   -                   -
pinned-and-gone   -                   -                   -
~~~

A million runs, nothing found, and the mistake is there. Names of 17 and 18 letters were written into `failed` again and again. The input reached the bug each time, but nobody was watching that place. In lesson 03 you called this the *oracle*. More runs don't help if the oracle is blind. Here, the guarded build is the better one, or a rule of your own: "a job fails only after an `x`".

## Check it

1. The guarded build stops the program at the long name. Is the bug a security problem now?
2. Why don't you ship the build with AddressSanitizer?
3. Your team has 200,000 lines of C, and nobody will write them again. What do you do first?

<details><summary>Answers</summary>

1. It still is, but a smaller one. Whoever sends the name can end the program, as often as they like. Before, they could change data. So it goes from "harmful for data" to "bad for availability", as in lesson 04's table.
2. It takes about twice the time and several times the memory. It's also not made for it: it's a tool for testing, it prints addresses, and it has settings that somebody could use. What you can do is to send a small part of the real traffic, as a copy, to a checked build.
3. Switch the protections on. That's one line in the build file, and it covers everything. Then run the tests that you have with the sanitizers. Then fuzz the code that reads what strangers send. New code, and the parts that read input, can be in a safe language. You needn't rewrite the rest: old code that hasn't changed for years has fewer and fewer bugs that are left to find.

</details>

**Explain it:** Why does ASan miss a write from one field into the next? What's the difference between a protection and a repair? What did Miri not tell you, and why?

**Read.** The OpenSSF's [*Compiler Options Hardening Guide for C and C++*](https://best.openssf.org/Compiler-Hardening-Guides/Compiler-Options-Hardening-Guide-for-C-and-C++.html). Compare its list with your `build.sh`: which ones are missing, and why might that be?
