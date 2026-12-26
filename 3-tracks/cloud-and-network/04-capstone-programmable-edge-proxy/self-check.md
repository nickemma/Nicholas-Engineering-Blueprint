# Programmable edge proxy capstone self-check

1. Which event changes the route for future requests? What can a request that overlaps publication observe?
2. Why check a fresh request before releasing the held one? What exactly does the negative control interrupt?
3. What does a rejected candidate do to the active generation? How is rollback ordered?
4. Which timestamps account for client launch lag? How are driver drops represented in a trial?
5. Which process contributes to the RSS series? What event can fall between two samples?
6. Which work do the paired CPU flame graphs cover? What measurement supports an end-to-end claim?
7. What must the extracted project contain to pass the gate independently? How would an operator recover the desired routes after a restart?

## From memory

Draw a swap, failed update, and rollback with one held request and one timed workload. For each operation, name the expected outcome and the artifact that would confirm it.

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

Routes used to change once an hour. Now each of 5,000 customers can change their own, and at peak there are 50 changes a second. Reloads under traffic were free in your measurements. Are they still?

<details>
<summary>One good answer</summary>

Not necessarily. You measured a few reloads, with p99 hardly different ([evidence](evidence/README.md)). At 50 a second, two costs show up. Each change builds and checks the *whole* table, for one customer's route. And changes go one after the other: each has its own generation, and is confirmed before the next one. If building, checking and confirming take more than 20 ms, they pile up, and a customer waits longer and longer for a change. The requests themselves are fine, because each one picks its origin at the start.

Collect the changes: publish at most, say, five times a second, with all that came in since. Nobody notices 200 ms. Then measure again at that rate, with 5,000 routes in the table, since your test had neither. If building still costs too much, split the table by customer, and exchange only one part. [lesson 01](lessons/01-define-the-reload-contract.md) for the contract, [lesson 03](lessons/03-measure-throughput-and-memory.md) for the measurement.

</details>
