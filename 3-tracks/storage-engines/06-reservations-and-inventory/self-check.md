# Reservations and inventory · Self-check

Write an answer before reopening the lessons.

1. A leg has 100 seats, an allowance of 4, and `M`, `B`, `Q` limits of 70, 40 and 15. It has sold 15 `Q`, 20 `B` and 50 `Y`. How many can each class still sell, and which nest decides each answer?
2. Why does the inventory guarantee "never past the booking limit" rather than "never more tickets than seats"? Who decides the allowance, and from what?
3. A hold's deadline is 1,400 ms. A confirm stamped 1,400 arrives. What happens, and why does the answer have to be the same on every replica?
4. Name three things a deterministic state machine must not do inside `apply`. For each, say how it would make two replicas diverge.
5. Why does `apply` take the maximum of its clock and the entry's `now`, instead of just using `now`?
6. A two-leg hold succeeds on leg 1 and fails on leg 2. What must the order service do before it answers, and what goes wrong if it doesn't?
7. Without request IDs, a retried hold doesn't double-hold seats. What does go wrong, and which layer prevents each problem?
8. Go sends `Allowance: 0` with `omitempty`, and Rust has no default for the field. What does each side see, and where would you fix it?
9. Why does each arrival get one transfer arc, not one per possible connection? How does a search still reach the later departures?
10. In lesson 05, the round trips cost more as the load grew. Which two measurements separated the process boundary's cost from the state machine's, and what did each show?
11. Explain how a reverse arc lets min-cost flow undo an earlier choice. Use the crafted case's second path and its cost of 1,930.
12. Dijkstra scanned four times fewer arcs than Bellman-Ford and still ran slower. What did the profile show, and why did the fix help less than the arc counts suggested?
13. Give one rebooking situation that min-cost flow, as built here, can't solve exactly, and say why.

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Your overbooking allowance comes from years in which 5% of passengers didn't show up. After a new rule about refunds, it's only 1%. What happens if you change nothing?

<details>
<summary>One good answer</summary>

The seats don't change, but the people come. With 5%, an allowance of six already meant that somebody was turned away on 56% of all full flights. With 1%, nearly everyone with a ticket stands at the gate, and it's nearly every full flight.

So lower the allowance, perhaps to one or none, and work it out again with the new number, as in [lesson 01](lessons/01-sell-against-a-booking-limit.md). The lasting fix is to stop treating it as a constant. It rests on something that you can measure for each flight, and it should be recalculated when that moves. And check the price of being wrong on each side: an empty seat, or a night in a hotel.

</details>

**2.** The inventory moves from a child process to another machine: 0.5 ms for each question and answer. A search looks at ten legs. How long does it take now, and what do you do?

<details>
<summary>One good answer</summary>

If each leg is a question of its own, 10 × 0.5 = 5 ms for the network alone, for work that takes microseconds. In one batch it's 0.5 ms, whether you ask about ten legs or fifty. Batching was already more than twice as fast over a pipe, and over a network it decides everything.

The next step is to ask less often: keep a copy of what's available, and accept that it may be a second old. That's fine for a *search*. The hold still goes to the inventory, which checks again, and refuses if the seat is gone. So a stale search costs an apology, and never a double sale. [lesson 05](lessons/05-search-multi-leg-trips.md) for the numbers, [lesson 02](lessons/02-hold-seats-with-a-ttl.md) for the hold.

</details>

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
