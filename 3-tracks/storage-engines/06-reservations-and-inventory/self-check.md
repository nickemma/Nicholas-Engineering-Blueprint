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

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
