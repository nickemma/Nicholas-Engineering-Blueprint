# The proxy's control plane · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 05: Deliver signed events to registered destinations

1. What does a webhook signature cover, and what attack does each part stop?
2. Why does a duplicate get `200`? Why is an ID remembered only after the work succeeds?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 05 | What does each signed part of a webhook (ID, timestamp, body) protect against? | | |
| 06 | How does a service prove who it is to OpenBao? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** You used to have one proxy, and now there are a hundred. You publish generation 42, and 97 confirm it. What's the state of your system, and what do you do about the other three?

<details>
<summary>One good answer</summary>

Two versions are live. The 97 use the new routes, and the three go on with generation 41, which was valid and still works. That's no emergency. It becomes one if 42 has switched off something that 41 still needs. So first add the new, and remove the old only when nobody uses it any more.

Send 42 to the three again. That's always safe: whoever has it already answers `unchanged`. Don't roll back the 97 because of them. Watch which generation each proxy has and for how long, and raise the alarm when one stays behind. Next time, begin with one proxy, then ten, then all, so that a bad route meets one and not a hundred. [lesson 01](lessons/01-push-a-versioned-snapshot.md) for generations, [lesson 02](lessons/02-check-and-apply-a-route.md) for checking first.

</details>

**2.** This time it isn't a certificate that leaked, but the key of your *CA*. You've practised rotating certificates. Does that help?

<details>
<summary>One good answer</summary>

Not by itself. Whoever has the CA's key can make as many valid certificates as they like, with any name, also that of the controller. New certificates from the old CA change nothing.

You need a new CA, and the overlap goes one level up. First, both sides trust the old one *and* the new one. Then everyone gets a certificate from the new one. Then the old one is no longer trusted, and only at that moment the thief is out. In a normal rotation, you take your time between the steps. Here each minute counts, so it's good if you've done it before. Until you're through, look at who has connected, and check the applied generations. [lesson 04](lessons/04-rotate-management-certificates.md) for the overlap, [lesson 03](lessons/03-bind-management-peer-identities.md) for who may do what.

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| A replayed webhook, a changed body, a stale timestamp: each refused | | |
| Management certificates rotated with no errors | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
