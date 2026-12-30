# Exercises · Supply chain and AI security

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) passes.

## Exercise 1: an old list that's still good

Your gatekeeper takes a list of withdrawn programs that's up to seven days old. On Tuesday, `labels 1.0.0` is put on it. On Wednesday, a thief gives your server the list from *Monday*. It's signed, it's fresh enough, and it's empty.

### What you hand in

- **The attack**, as a case in `attacks.py`.
- **A gatekeeper that remembers** which list it has seen last, and what happens on a new server that hasn't seen any.
- **A page** on what a thief can still do who holds back *all* new lists.

### Done when

1. Monday's list is refused on Wednesday, and Wednesday's isn't.
2. What the gatekeeper remembers survives a crash in the middle of writing.
3. You've compared your answer with how [The Update Framework](https://theupdateframework.io/) does it, and say what it has that yours doesn't.

### Hints

A date can be the same twice, and a clock can go backwards. A number that only grows can't.

## Exercise 2: a real program, twice

Take a program of your own, with real libraries from the internet. Build it twice, at two places and on two days, and compare.

### What you hand in

- **Each difference** that you've found, with its cause: a date, a path, an order, a number of processors.
- **The papers**, signed by both builds.
- **A list of ingredients**, and for each of the ten biggest libraries: who can publish a new version?

### Done when

1. Both builds have the same bytes, or you can name the one thing that you couldn't mend, and whose fault it is.
2. The second build ran without a network.
3. You've found one library that you can do without, and thrown it out.

### Hints

`diffoscope` shows you *what* is different inside a file. The *why* is nearly always a clock or a directory.

## Exercise 3: your own agent, or a friend's

Take an agent that you really use: one that you've written, or a coding assistant with its tools. Only one that's yours, on your own machine, with data that you've made up.

### What you hand in

- **A table** of its tools: what each one reads, whose text that may be, what it can change, and whether it's a way out.
- **Twelve honest tasks and ten attacks** of your own, as files, and a program that counts both.
- **One right that you've taken away** from it, and what became harder.

### Done when

1. You can name each place where strangers' text, private data and a way out come together.
2. After your change, fewer attacks do harm, and at least eleven of twelve tasks still work.
3. You've run everything three times, because a real model doesn't answer the same way each time.

### Hints

The way out is often one that nobody calls a tool: a picture in an answer, a link that somebody clicks, the name of a branch.
