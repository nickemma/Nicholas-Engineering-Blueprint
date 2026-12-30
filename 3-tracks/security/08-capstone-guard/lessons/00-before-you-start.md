# 00 Before you start

A factory has eight machines. The office wants to know how they're doing: pressure, speed, temperature. The factory's network isn't connected to anything, and that's on purpose. If a stranger gets into the office's network, they mustn't be able to stop a press with a person next to it.

So somebody has to stand between the two networks. That's a **guard**: a small program that lets readings out, nothing else out, and nothing at all in. You'll find guards wherever two worlds meet that don't trust each other: power plants, hospitals, banks, trains, governments. The people who build them get paid for saying no.

~~~text
        the factory's network            the guard              the office's network

  press-01 ──┐                    ┌──────┐  wire   ┌─────┐
  oven-02  ──┼── readings ───────▶│ high │ ──────▶ │ low │ ── readings ──▶ the office
  pump-04  ──┘                    └──────┘ ◀─ ─ ─  └─────┘
                                            one bit
     nothing comes back here                             doesn't get further than here
~~~

In our story, Switchyard runs in the office, and it turns readings into jobs like "look at pump 3 before Friday".

This is a capstone. It takes three weeks, and there's less help than before. You need Rust from [Rust for systems](../../../../2-core/05-rust-for-systems/README.md), your fuzzer from [Finding bugs](../../02-finding-bugs/README.md), and Docker.

**[The rules](../../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too.** You'll play an attacker, but only against your own guard, on your own machine.

## Write the design before you build

Take an evening for it, and one page. [Write the design before you build](../../../design-docs.md) shows you how. Answer these before you look at lesson 01, and don't change your answers later. At the end, you'll write next to them what really happened.

1. What exactly may leave? Who decides that, you or the factory?
2. A machine in the factory has been taken over. It wants to get the recipe for the product out. What can it try?
3. The office has been taken over. What can it try?
4. The office is down for an hour. What happens to the readings? Who may know?
5. The guard meets something that it doesn't understand. What does it do?

## Set up

You need Rust 1.100 or newer, Python 3.11 or newer, and Docker. There are no packages to download: the guard has no dependency at all. Each one would be code that you'd have to trust.

~~~bash
mkdir ~/guard-lab && cd ~/guard-lab
~~~

<!-- run: git init -q && git config user.name Ada && git config user.email ada@example.com && printf 'target/\n__pycache__/\n' > .gitignore && mkdir -p src/bin tests -->

~~~bash
git init -q && git config user.name Ada && git config user.email ada@example.com
printf 'target/\n__pycache__/\n' > .gitignore
mkdir -p src/bin tests
~~~

<!-- file: rustfmt.toml -->
~~~toml
max_width = 140
use_small_heuristics = "Max"
~~~

These are the machines. In a real factory, somebody signs this list.

<!-- file: machines.txt -->
~~~text
press-01
press-02
oven-01
oven-02
pump-01
pump-02
pump-03
pump-04
~~~

The guard will run in containers with nothing in them but one program each. For that, Rust needs one more target. If you've done Part 04, you have it:

~~~bash
rustup target add x86_64-unknown-linux-musl   # on ARM: aarch64-unknown-linux-musl
~~~

Save your design as `DESIGN.md`, and commit it.

**Read.** In [NIST SP 800-53](https://csrc.nist.gov/pubs/sp/800/53/r5/upd1/final), three controls: AC-4 (information flow enforcement) with its enhancement 7 (one-way flow mechanisms), SC-31 (covert channel analysis), and SC-7(18) (fail secure). That's what an auditor will ask you about. All three will be yours at the end.
