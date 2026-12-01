# AWS and Terraform · Exercises

This page has two parts, and neither has solution code.

- **Extend what you built.** You change the configuration from lessons 01–06 and write the plan tests that prove the change, without step-by-step help.
- **A new exercise:** reviewing a second environment, one change at a time.

Both parts are optional practice. The unit is done when [the gate](gate/README.md) passes. Do the extensions on a branch (`git switch -c extend/aws`), so your lesson code stays as the gate expects it. Everything here runs offline, with the mock provider; no AWS account is needed.

## Extend what you built

**Time:** about 3 hours each.

Each extension says what the finished configuration must do, not how to write it. Everything it needs was taught in lessons 01–06. The hints are folded away: open one only when you're stuck. You prove each one with a new test file of your own, `infra/tests/extensions.tftest.hcl`, next to lesson 06's. **Lesson 06's tests must keep passing unchanged.**

### Extension 1: a second queue

1. **What you're adding:** a second queue, `notices`, for a future consumer.
2. **The finished result:**
   - The `notices` queue has its own dead-letter queue, with the same redrive (5 receives) and encryption as `delivery`, and its own dead-letter alarm.
   - Adding it takes a one-word change. If you find yourself copying resource blocks, look again at how lesson 03 builds the queues.
   - The delivery task's role still reaches **only** the delivery queue: not `notices`, and not `*`.
   - With both extensions done, the plan is 75 resources.
3. **What your test must check:**
   - two main queues, two dead-letter queues and two dead-letter alarms;
   - `notices` redrives to its *own* dead-letter queue;
   - the delivery policy's resource is the delivery queue's ARN and is **not** the notices queue's.
4. **Done when:** your test passes, lesson 06's tests pass, and a copy where the delivery policy's resource is changed to `"*"` fails **your** test with your error message.
5. **Stretch goal:** give the future notices consumer its own task role, scoped like `delivery`'s, and assert that neither role can reach the other's queue.

<details>
<summary>Hint 1: where to look</summary>

Lesson 03's `queues.tf` builds the queues with `for_each` over a set, and lesson 05's dead-letter alarm uses `for_each` over the dead-letter queues. Lesson 06's test shows how to compare a policy's resource with a queue's ARN.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Comparing ARNs in a plan needs them to be known during planning: give every queue you compare a fixed ARN with `override_resource`, the dead-letter queues included, or the test reports `Unknown condition value`. `length()` counts the instances of a `for_each` resource.

</details>

### Extension 2: a NAT gateway per zone

1. **What you're adding:** lesson 02's check question 3 named the weakness: one NAT gateway, so losing its zone cuts every task off from the internet. Give each zone its own.
2. **The finished result:**
   - Two NAT gateways, each with its own elastic IP, each in the public subnet of its zone.
   - Each task subnet's route table sends `0.0.0.0/0` to the NAT gateway **in the same zone**.
   - The database's route table is unchanged: still no routes.
3. **What your test must check:** for each zone `i`, NAT `i` is in public subnet `i`, task route table `i` routes to NAT `i`, and task subnet `i` is associated with route table `i`.
4. **Done when:** your test passes, lesson 06's tests pass, and a copy where both route tables point at the first NAT fails your test.
5. **Stretch goal:** a second NAT gateway costs money every hour. Find the hourly price of a NAT gateway in your region and write one sentence on when a lab should keep one and production should have two.

<details>
<summary>Hint 1: where to look</summary>

Lesson 02's subnets use `count = 2` with `count.index` to pick each zone. The NAT gateway, its elastic IP and the tasks' route table each exist once today.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Give the three single resources a `count` and index them by `count.index`. Every reference to them then needs an index too: Terraform's errors will point at each one. In the test, `alltrue([for i in range(2) : ...])` checks a condition for both zones, and `one(...)` turns a block that appears exactly once into its value. Fix the NAT IDs, public subnet IDs and route table IDs with `override_resource` so they can be compared.

</details>

## Exercise: review a second environment (about 3 hours)

1. **What you're doing:** a reviewer's job. A second Switchyard environment, say staging, is planned from the same configuration with different inputs. You prove it's as safe as the first, and that each safety rule really is enforced.
2. **The finished result:**
   - A second test file plans the stack with staging inputs: a narrower client range (a single `/32`), and a different budget email and limit.
   - It asserts that tasks and the database stay private, the entry point is HTTPS from that range only, and the delivery role can neither send messages nor reach any other queue.
   - In temporary copies, you change **one** rule at a time and record which assertion catches it. Change the database ingress to an address range, add `sqs:SendMessage` to the delivery role, give the API service a public IP, and set the listener to HTTP on port 80.
3. **What to hand in:** a short table with four rows, the change and the assertion message that caught it, plus any change that **no** assertion caught.
4. **Done when:** all four changes are caught, or you've added the assertion that catches the one that wasn't, and shown the copy failing it.
5. **Hints:** lesson 06's `variables` block and `run` blocks are the shape. Lesson 02's "Break it" and the gate's negative control show how to make a disposable copy and break one thing.
