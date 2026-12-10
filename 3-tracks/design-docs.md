# Write the design before you build

> For the three capstones · ~2 h before the capstone's lesson 01, ~1 h after its gate passes

Each capstone's lessons show you a design and then build it. That's a good way to learn how something is built, and a poor way to learn how to **decide** what to build: by the time you see the lesson's answer, you can't tell whether you'd have reached it.

So before lesson 01, you write your own design: a short document, `DESIGN.md`, in your capstone workspace. Then you build the capstone as the lessons show. After the gate passes, you go back to your document and write down what changed and why. The gap between what you predicted and what happened is the part that teaches you most, and it's the part a reviewer in a real team reads first.

This is how design works at most engineering organisations: someone writes a short document, others review it before code is written, and the document is checked against reality afterwards. The capstone's `ADR.md` records the decisions the lessons made. Your `DESIGN.md` records the ones **you** made, before you knew.

Each capstone's lesson 00 gives you a prompt: the questions that matter for that project. This page gives you the template, a checklist to review it against, a way to have an AI review it, and a worked example.

## The template

Create `DESIGN.md` with these headings, in this order. Aim for one to two pages. A design document that nobody reads in five minutes doesn't get reviewed.

~~~markdown
# Design · <what you're building, in a few words>

## Problem
## Constraints and non-goals
## Options
## The choice
## How you'll know
## Risks
## What changed
~~~

- **Problem.** What fails, or can't be done, without this? For whom? One paragraph. If you can't say it without naming your solution, you haven't found the problem yet.
- **Constraints and non-goals.** What you can't change (the languages, the code you're building on, one machine, the time you have) and what you're deliberately not doing. Non-goals stop a review drifting into problems you aren't solving.
- **Options.** At least two real ones, each in a few lines, each with what it costs. "Do nothing" or "the simplest thing" is often one of them. An option you only list to dismiss isn't an option.
- **The choice.** Which option, and which trade-off you're accepting by choosing it. Name what you're giving up.
- **How you'll know.** Every claim the design makes, paired with the test or measurement that would show it, and what result would make you change course. "It stays under 1 ms" is a claim; "p99 under 1 ms in the matched benchmark, or I move the parse off the hot path" is something you can check.
- **Risks.** What could make the choice wrong, how you'd notice, and what you'd do. A risk with no way to notice it is a hope.
- **What changed.** Leave it empty until the gate passes. Then fill it in (see below).

## Review it before you build

Read your document against this list, or better, have someone else do it. Fix what fails before you start lesson 01.

1. Could someone who hasn't read the capstone tell, from **Problem** alone, what goes wrong today?
2. Is every **constraint** really fixed, and is there at least one **non-goal**?
3. Are there at least two **options**, and does each one have a real cost?
4. Does **The choice** say what you're giving up?
5. Is every adjective (fast, safe, scalable, reliable) backed by a number or a test in **How you'll know**?
6. Does each check say what result would make you change the design?
7. Does each **risk** say how you'd notice it?
8. Does the document say what happens when things fail (a crash, a slow dependency, a client that disappears), not only when they work?
9. Could you start building from it tomorrow? What would you build first?
10. Is anything in it there to sound good rather than to decide something? Cut it.

## Have an AI review it, then judge the review

An AI reviewer is fast and tireless, and it's often confidently wrong. The skill is to use its review without trusting it. Give it your document and this prompt:

~~~text
You are reviewing a short design document before any code is written.
Review it for: an unclear problem, constraints that aren't really fixed,
missing or straw-man options, a choice that doesn't name its trade-off,
claims without a test or measurement, risks with no way to notice them,
and failure cases that aren't covered. For each issue, quote the line,
say what's wrong, and say what would fix it. Don't rewrite the document,
and don't add requirements it doesn't need. If a section is fine, say so.
~~~

Then go through its points one by one and give each a verdict, with a reason you can check:

- **Right:** the document really has that gap. Fix it.
- **Wrong:** say why, pointing at the line of your document, or at the lesson or measurement, that shows it. Common ones: it invents a requirement the capstone doesn't have, or "fixes" something with a technology the constraints rule out.
- **Can't tell yet:** it depends on something you'll only learn by building. Add it to **Risks**, with how you'll notice.

Keep the review and your verdicts under a `## Review` heading at the end of `DESIGN.md`. Don't paste anything into an AI tool that you wouldn't publish: the capstone is meant to be public, but your workplace's code isn't.

## After the gate: what changed

When the capstone's gate passes, before you package it, fill in **What changed**. Go through your document section by section and compare it with what you built and measured:

- For each check in **How you'll know**: what you predicted, what you measured, and the evidence file it's in.
- For each place where the lessons' design differs from yours: which one you'd choose now, and why. Sometimes yours was fine, and the lesson made a different trade-off. Say which.
- For each **risk**: did it happen? Did you notice it the way you said you would?
- Anything that surprised you, and what you'd look at first next time.

"Nothing changed" is only a finding if you checked each section and can say so. The capstone's export refuses to package without a `## What changed` section, but nothing grades what's in it: it's for you and for whoever reads your project.

## A worked example: Core 08's metadata gateway

Here is a design document for something you've already built: Core 08's gateway, written as if before that module's lesson 03, by someone who knew Core 07. Compare it with what Core 08 actually did. Its **What changed** section is written from Core 08's real outcomes.

~~~markdown
# Design · An authenticated gateway in front of the metadata service

## Problem
Core 07's metadata peers listen on Unix sockets and trust whoever connects.
Clients elsewhere on the network now need to read metadata, and a few need
to change it. Exposing the sockets would let any client that can reach them
read and change everything, with no record of who did.

## Constraints and non-goals
- Core 07's peers don't change: same socket API, same commands.
- One host, one lab account; peers and gateway run as that account.
- Go, standard library for TLS.
- Non-goals: per-key permissions, multi-host deployment, peer-to-peer
  authentication, finding the leader automatically.

## Options
1. API keys in a header, checked by the gateway. Simple, but a shared
   secret: every copy of the key *is* the client, and it says nothing
   about the server.
2. Mutual TLS at the gateway: a lab CA issues a certificate per client,
   with the identity signed in; the gateway authorizes by that identity.
   Costs a CA to run and certificates to issue and renew.
3. mTLS at every peer as well, so the gateway isn't trusted either.
   Removes the shared local trust, at the cost of per-peer certificates
   and rotation, for a boundary that is one host today.

## The choice
Option 2. Accept that everything running as the lab account shares one
local trust boundary (the socket directory), in exchange for one boundary
to build, test and recover. Revisit when peers move to separate hosts.

## How you'll know
- Missing or untrusted client certificates fail during the handshake,
  before any HTTP. A reader's write fails with 403. If an untrusted
  client ever reaches the handler, the design is wrong.
- The gateway forwards a command it rebuilt from a strict decoder, never
  the client's bytes: a smuggled field and a body over 4 KiB both get 400
  and never reach a peer.
- No request body or key material appears in the gateway's logs: checked
  by grepping the logs for a synthetic value.
- Availability is measured from a client: a probe reads a known value
  through the gateway, and an alert fires when fewer than 3 of the last 4
  attempts are good.

## Risks
- The gateway points at one configured peer. If that socket is missing or
  that peer stops serving, clients lose access while Raft is healthy.
  Noticed by: the probe and its alert, not process monitoring.
  Response: restore the last configuration that worked, per a runbook.
- The CA's signing key is the root of every identity. Noticed by: nothing,
  if it leaks. Response: keep it off the gateway host; short certificates.
- Certificates expire after a day. Noticed by: handshakes failing.
  Response: re-issue; automatic renewal is out of scope here.

## What changed
- The probe and alert were right, and were the only thing that noticed:
  in the game day, a gateway restarted with a valid configuration naming
  a missing socket stayed up, TLS kept working, and every request got 503.
  Process checks would have said everything was fine.
- I'd planned to decide the probe's deadline later; the lessons fixed it
  at 200 ms against a 750 ms upstream timeout. I'd now write that in.
- The risk about certificate expiry was real and bigger than I thought:
  the Kubernetes unit's lab, whose certificates came from this module's
  same one-day script, stopped electing a leader a day later with every
  Pod still "Running". I'd move
  renewal from a non-goal to a requirement (the Tenancy unit's lesson 09
  does, with SPIRE).
- The key file and socket directory permissions became start-up checks:
  the gateway refuses to start if either is readable by others. I hadn't
  thought of that as part of the design; it is.
~~~

Notice what it does: the problem names who is hurt, each option has a cost, the choice names what it gives up, every claim has a check with a number, and each risk says how it would be noticed. And what changed is specific: which prediction held, which was missing, which risk turned out bigger.
