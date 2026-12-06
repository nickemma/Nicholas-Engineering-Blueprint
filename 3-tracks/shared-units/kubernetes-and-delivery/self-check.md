# Kubernetes and delivery · Self-check

Answer from memory, then check yourself against the lessons.

## Per lesson

### 01 Run Switchyard on kind

1. Which probe controls routing, which can restart a container, and which protects a slow start? What does each do when it fails?
2. You delete a Pod owned by a Deployment. Which object notices, and why did lesson 01's job disappear?

### 02 Reach a service by name

3. How does a client find a Service after the selected Pod is replaced? What's in an EndpointSlice, and what does `ready=false` mean for traffic?
4. Why did a mistyped selector break the stable route only after 30 seconds?

### 03 Deploy the jobs path with persistent storage

5. Draw the jobs API, worker, migration Job, Secret and PostgreSQL claim. Which state survives replacing each Pod, and what deletes the data?
6. Why is it acceptable for the API to crash at install time, and when would it not be?

### 04 Give each Raft peer a stable identity

7. Name the links between a StatefulSet ordinal, a voter ID, a peer certificate and a log claim. Which observation shows a replaced voter came back with its own log?
8. List the four ways the bridge refused messages in the "Break it", and the layer each came from.

### 05 Roll out a canary with Helm

9. Why can an old, ready Pod hide a failed candidate? Which signal caught it anyway?
10. Name the three signals used to judge a candidate.

### 06 Build once and promote by digest

11. Which step can sign, and which can only verify? How do an image and its SBOM stay bound to the deployed digest?
12. What three checks does `promote.sh` make, and why must the promotion then be recorded in Helm?

### 07 Follow a request through the cluster

13. Given two spans, which IDs establish that they're in the same trace, and which one called the other?
14. Why is an incoming all-zero trace ID refused?

### 08 Alert on budget burn

15. Calculate the burn rate when 8% of requests fail against a 99% objective. Would the lab's rule fire?
16. Why two windows and a hold time? What did the naive rule do with a four-second blip?

### 09 Reconcile worker replicas against backlog

17. Why read the durable queue gauge, and why write the scale subresource? What happens when the sample is `NaN`, or an update races another writer?
18. Why does the chart drop the worker's `replicas` when the scaler is on?

### 10 Enforce the deployment boundary

19. Which control applies at admission, which at API authorization, and which when one Pod connects to another?
20. Why did the impostor Pod get through, and what would have stopped it?

## From memory

Draw the path from an image produced by `ci-release.sh` to a running candidate and then stable. Describe how you'd show the candidate failing readiness, keep the stable path available, restore the release, and verify the old data is still readable. For each step, name who acts, what they observe, and the evidence you'd keep.

## After the extensions

If you did [Extend what you built](exercises.md#extend-what-you-built), answer these out loud or in writing, as you would to a reviewer:

1. Which decision in your extension would you defend, and what alternative did you reject?
2. What was the hardest bug, and how did you find it?
3. How do you know it works? Name the check or captured run that would fail if someone broke it tomorrow.

For more questions and a place to record your evidence, use the [extended review](extended-review.md).
