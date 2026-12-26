# Rust inference gateway · Self-check

1. Why can a read end inside a UTF-8 character, a CRLF pair, or an SSE event? Which state must survive that read?
2. When do multiple data lines become a dispatchable event? How are incomplete events handled at EOF?
3. What is reserved before generation and when is that reservation charged? Which timestamp drives refill?
4. What failures cause 422, 429, and 503? Which one reflects a full set of active slots?
5. Which object holds the slot after the handler returns? What stops the upstream body on downstream disconnect?
6. Why do the upstream idle timer and connection lifetime guard different waits?
7. What distinguishes first content from first transport data? Which conditions allow the gateway to send the success marker?
8. What additional measurement would show that a real model host reclaimed generation capacity after cancellation?
9. What does a model server remember after an answer, and what does that save the next request? What makes it forget?
10. Why does the router hash each block together with everything before it? Why does the tenant's name go in first?
11. A replica remembers your whole prompt, and another one is idle and empty. When is the idle one better?
12. Why does the price of a place include what its slot would forget?
13. The router retries on another replica only before the first byte of an answer. What would go wrong later?

## From memory

Draw the client, gateway, and model server. Mark where the permit and token reservation begin and end. Predict the status and final SSE event for saturation, quota exhaustion, disconnect, and successful completion, then compare with the gate.

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** A tenant complains: "We're refused, though we've used only a tenth of our budget." You find that they ask for at most 4,000 tokens each time, and get about 300. Who is right?

<details>
<summary>One good answer</summary>

Both. The gateway takes prompt *plus maximum output* from the budget before the request starts, because it can't know how long the answer will be. If it only counted what was used, a tenant could start a hundred requests at once, and blow through the budget before the first one ends.

The quick fix is theirs: ask for 500 and not for 4,000. You can help by showing both numbers, reserved and used. Giving back what wasn't used, when the answer is complete, is possible too. But think about streams that break off: if a cancelled request gets everything back, cancelling becomes a way to work for free. [lesson 03](lessons/03-reserve-weighted-tokens.md) for the bucket, [lesson 04](lessons/04-own-admission-through-the-response.md) for the reservation.

</details>

**2.** All tenants now use the same system prompt of 2,000 tokens. The router keeps each tenant's prompts apart. A colleague wants to share them, "for speed". What do you say?

<details>
<summary>One good answer</summary>

They're right about the speed: reading the prompt is most of the wait for the first word, and a replica that remembers it saves that. In the [evidence](evidence/README.md), routing by what a replica remembers cut the median from 2.8 seconds to 0.3 or 0.4.

But a shared memory answers a question that nobody should be able to ask: "has somebody else sent this text already?" The answer is in how quickly the first word comes. For a prompt that *you* wrote and everybody has, that's no secret. So share exactly that part, by name and on purpose, and keep everything after it apart. Never share just because two texts happen to begin alike. [lesson 08](lessons/08-route-to-the-replica-that-remembers.md)

</details>
