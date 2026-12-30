# Inference gateway capstone · Self-check

1. Which chat requests does the compatibility profile accept? Where is output usage still validated when a caller suppresses the usage frame?
2. Why does the benchmark wait for first content? What starts and ends the interval in its TPOT calculation?
3. What happens to throughput and error accounting when text and usage arrive before a missing terminal marker?
4. Which work did the typed decoder remove? What input still needs serialization before downstream framing?
5. Why do both variants use an identical model, prompt, admission policy, and warmed block order?
6. Why can an isolated parser win coexist with a similar whole-request throughput?
7. How do upstream-body ownership and the connection lifetime affect what happens to the generation permit on cancellation?
8. Which parts of the source package would you inspect before allowing traffic across hosts?

## From memory

Write a small table of expected outcomes for success, a rate-limit response, idle timeout after headers, and client disconnect. Mark which of those can contribute to completed-token throughput. Compare it with the gate output and raw samples.

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

You've made the stream decoder faster, and the profile proves it. Your boss asks why the gateway still produces only 27 tokens a second, and wants ten times as many. What do you tell them?

<details>
<summary>One good answer</summary>

That the decoder was never what they were waiting for. With the old one and the new one, the numbers are the same within their noise: 21.8 and 22.0 tokens a second with one request at a time, 27.1 and 27.4 with two ([evidence](evidence/README.md)). The time goes into the model, on a processor. Faster parsing is worth having when a gateway handles thousands of streams, and here it handles two.

For ten times as many tokens you need another place to look: a GPU, a smaller or compressed model, or more requests in one batch. And a warning belongs with it. With two requests at once, the total went up, but the first word took twice as long, 549 ms and not 290. "More tokens a second" and "quicker for each user" are two wishes. [lesson 03](lessons/03-profile-the-parser-in-isolation.md) and [lesson 04](lessons/04-run-the-pinned-cpu-model-matrix.md)

</details>
