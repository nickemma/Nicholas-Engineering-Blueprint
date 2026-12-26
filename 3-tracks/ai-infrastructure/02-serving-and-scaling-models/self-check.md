# Serving and scaling models · Self-check

Answer from your own code and evidence. A term's definition is not enough: predict an outcome and identify the check that could disprove your prediction.

## Serving and measurement

1. Why can earlier keys and values be cached without changing a causal transformer's answer? What bug does cached/uncached parity catch?
2. Derive KV bytes from layers, KV heads, head dimension, tokens, batch size and element size. How does grouped-query attention change the result?
3. Why do long prompts mostly change prefill, while long answers repeatedly incur decode work? What else contributes to TTFT?
4. Why is a streamed text delta not necessarily one token? Which record gives authoritative output usage? What does EOF without `[DONE]` mean?
5. Static batching, continuous batching and request concurrency: describe the different scheduling decisions. Where does the tick model stop predicting reality?
6. Why does a closed-loop client hide overload? How can an open-loop client still become the bottleneck?
7. Explain the distinction between arrival-order warmup and completion-order warmup. Why retain failed arrivals in an SLO denominator?
8. Which of the historical captures can support a prefill trend? Why does this module refuse to publish the old knee as established capacity?

## Gateway and operation

9. Where does Switchyard establish tenant identity? Why cannot the gateway trust a tenant header or raw token count from the caller?
10. Why must the chat template match the server when reserving tokens? Predict the effect of omitting role markers.
11. Explain reservation on cancellation and retry. What does a fixed-minute window permit near its boundary? Why does a per-process limit fail when replicated?
12. What bounds waiting, generation and tokenization? What does the semaphore not guarantee about fairness?
13. Which context propagates disconnect upstream? Why does that not prove a GPU kernel stops? Why is a downstream write deadline also needed?
14. Why does a successful HTTP status not prove a successful generation? Why is first-byte latency only a diagnostic here?
15. Distinguish startup, readiness and liveness. What evidence decides their thresholds?
16. Why might queue-depth autoscaling react too late? What components are needed before an HPA can consume an application metric?
17. What happens to a ReadWriteOnce model volume during multi-node scaling? Where should model download/load time appear in the benchmark?
18. Which failure can an automatic retry make worse? Show your recovery definition and measured recovery evidence.

## Trust, cost and quality

19. What does a digest prove, and what does a signature add? What do neither prove about model training data?
20. Why must image admission and weight verification be separate? How can a PVC change after an init container verifies it?
21. Why is a valid signature for an older model insufficient authorisation for today's release? How is the authorised manifest bound to deployment?
22. What does each SBOM cover? What provenance is missing unless you write it explicitly?
23. Derive cost per million completed output tokens. How do idle time, cold starts and missing usage change the comparison?
24. Why freeze a quality rubric before comparing quantisation? What does a faster but lower-quality configuration establish?
25. Why can a point estimate of 100% on ten requests not establish a 99% objective? When is a Wilson bound the wrong uncertainty model?

## Distributed work and the GPU

26. Why do equal-shard, mean-loss DDP gradients match full-batch SGD? What changes for unequal shards or summed losses?
27. What crosses the network in data, tensor and pipeline parallelism? Which one replicates the full weights?
28. Why compare gradients as well as forward outputs? What does the microbatch loss divisor preserve?
29. What does the two-process pipeline exercise prove? What would be needed to demonstrate overlap and speedup?
30. Derive the simple pipeline bubble fraction. Which assumptions would a slow stage violate?
31. What makes a checkpoint atomic? Which additional state is needed to resume training without silently changing the experiment?
32. Why can a retry-safe Ray task still double-write external effects? What does the ledger lose when its actor dies?
33. Why can four remote sums lose to one local sum? Where do object references and bounded pending tasks help?
34. Why does Ray Train own process-group setup? What does the Serve example load once per replica?
35. Explain blocks, threads and the partial final CUDA block. Why check both launch errors and completion?
36. Why does an asynchronous transfer timer need synchronisation? What costs does a CUDA-event matmul timer exclude?
37. How do pinning and arithmetic intensity relate to your measured transfer/matmul results? Which results remain unmeasured without a GPU?
38. Why is Q4 llama.cpp versus FP16 vLLM not a pure serving-engine comparison?
39. Pick one report claim and identify its threshold, evidence, uncertainty, verdict and strongest threat to validity.

## From memory

Close the lessons. Use your own diagrams, code and retained measurements.

1. Trace one request through JWT verification, token reservation, waiting, prefill, decode, streaming completion and settlement. Mark every deadline and capacity bound.
2. Estimate KV memory for a model of your choice using its actual KV-head count, then compare with observed allocation. Explain the difference.
3. A server sends a role event at 20 ms, first text at 2 s, then disconnects. Classify HTTP success, first-byte latency, TTFT and completion under your objective.
4. Design an open-loop experiment that can reveal overload without letting client scheduling or prefix caching determine the result.
5. Demonstrate cancellation, bounded admission, an unauthorised tenant and a concurrent budget attack. Prove backend capacity recovery, not just a released semaphore.
6. Refuse an unsigned image, a tampered model and an unauthorised older signed release. Explain which control catches each and where its trust root lives.
7. Defend a batching/precision configuration using quality, all-arrivals latency, completed output-token cost and uncertainty. An unmeasured configuration has no accepted performance claim.
8. Recreate full-batch SGD with two DDP ranks; then show tensor and pipeline forward/gradient parity. Name what is replicated, sharded and transmitted.
9. Kill one training rank. Explain timeout, checkpoint state and data replay. Identify what your local correctness test cannot establish about the shaped network.
10. Show a duplicated Ray task result causing no duplicate durable effect. Explain what is still lost with an in-memory actor.
11. On a GPU, show a partial-block kernel check and repeated transfer/matmul completion timings. Without a GPU, explain the method and mark the results not measured.
12. Present one supported, one inconclusive/contradicted and one unmeasured claim from the report. State what evidence would change each verdict.

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Your users attach documents now. Prompts grow from 200 tokens to 8,000, and the number of requests stays the same. What changes in your model server, and what do you change?

<details>
<summary>One good answer</summary>

Three things grow by a factor of forty. The time to read the prompt, so the first word comes much later. The memory for the cache of keys and values, which has room for each token of each running request. And the tokens that each request takes from its customer's budget. A server with four slots may suddenly have room for one.

So the old knee is worthless: measure again, with the new prompts. Admit by tokens and not by requests, because two requests aren't the same size any more. Set a limit for the length, and refuse above it with a clear message, rather than running out of memory in the middle of somebody's answer. And ask whether the whole document has to be in there. [lesson 01](lessons/01-what-a-model-server-does.md) for the memory, [lesson 03](lessons/03-batching-concurrency-and-the-knee.md) for the knee, [lesson 04](lessons/04-put-an-admission-boundary-on-switchyard.md) for the budget.

</details>

**2.** Traffic can triple within ten seconds. Your autoscaler watches the queue, and a new replica needs 90 seconds until it's ready. Does it help?

<details>
<summary>One good answer</summary>

Not against this. For 90 seconds you have the old number of replicas and three times the requests. The queue grows, clients give up and try again, and when the new replicas arrive, they work on answers that nobody is waiting for.

What helps in the first minute has to be there *before*: some replicas in reserve, or a limit that refuses early and says when to come back. Then scaling takes over. You can also make the 90 seconds shorter, by having weights and image on the node already. Look at which phase takes longest before you choose. [lesson 06](lessons/06-deploy-a-slow-starting-dependency.md) for the phases, [lesson 04](lessons/04-put-an-admission-boundary-on-switchyard.md) for the limit.

</details>

Pass when you can predict each failure before running it, reproduce the relevant evidence, and explain every remaining limit. Return to the [module](README.md) for any lesson you can't yet defend. Questions on lessons 11 and 13 apply if you did those optional lessons.
