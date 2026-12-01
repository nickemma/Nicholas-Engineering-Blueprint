# AWS and Terraform · Self-check

Answer from memory, then check yourself against the lessons.

## Per lesson

### 01 Read what Terraform intends to change

1. Explain what the lock file, the plan and the state each record. Which belong in Git?
2. What does the mock provider check, and what can't it tell you?

### 02 Put the load balancer at the network boundary

3. Draw the path from a browser to PostgreSQL and name the rule that allows each hop. List the only planned ingress source to PostgreSQL.
4. What stops working when the single NAT gateway's zone fails, and what keeps working?

### 03 Give tasks a narrow identity

5. Which ECS role pulls the image and reads the database secret, and which role deletes an SQS message?
6. Why did the delivery policy show `(known after apply)` until you overrode the queue ARN?

### 04 Run Switchyard on Fargate with RDS

7. Follow the database password from creation to the API's process. Where is it never written?
8. Why do both services start at zero, and what stops two API coordinators overlapping during a release? What does that cost?

### 05 Exercise queue delivery and observe failures

9. Why does a failed handler leave the message unacknowledged, and what happens to it next?
10. What does a budget notification tell the operator, and what doesn't it do?

### 06 Review the plan and prove the policy checks

11. Which assertion detected the widened database ingress, and why must the gate check for that one by name?
12. Which facts about this stack still need a real AWS account to verify?

## After the extensions

If you did [Extend what you built](exercises.md#extend-what-you-built), answer these out loud or in writing, as you would to a reviewer:

1. Which decision in your extension would you defend, and what alternative did you reject?
2. What was the hardest bug, and how did you find it?
3. How do you know it works? Name the assertion that would fail if someone broke it tomorrow.

For more questions and a place to record your evidence, use the [extended review](extended-review.md).
