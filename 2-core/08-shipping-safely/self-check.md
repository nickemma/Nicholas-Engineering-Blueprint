# Core 08 self-check

| Lesson | Explain from memory |
|---|---|
| 01 | Which kernel feature changes what a process sees? Which feature accounts for its tasks? What does an image contribute? Why does `docker stop` take ten seconds for an image whose entrypoint is a shell script? |
| 02 | Draw the client, issuer, gateway, peer, and durable log. Mark which identity each boundary trusts and where write authority is decided. What did Go's default JSON decoder do with an unexpected `Role` field? |
| 03 | Explain why the client needs the server IP or hostname and why the gateway needs the signed client identity. Which processes need each private key? |
| 04 | Which exact fields are sent upstream? How do file permissions and trusted account ownership affect the Unix-socket boundary? |
| 05 | Convert a 99.9% SLO to allowed misses over 10,000 eligible attempts. Evaluate the rolling window for four successes, two failures, then three successes. If the gateway crashes, which reason does every attempt get, and why must it still count? |
| 06 | Explain why an allow-all policy can pass a positive-only test. Describe which property the decoder fuzzer checks and how the Rust wrapper protects the C call. Why did the oracle fuzzer miss the get-with-value bug until a seed was added? |
| 07 | State what changed, what the client observed, and which check established that the prior value survived. |

## Diagnose from memory

You observe three independent runs. The first client fails the TLS handshake. The second presents a trusted reader certificate and gets 403 on a write. The third presents that same certificate and gets 503 on a read.

For each, identify the stage that produced the result and the first observation you would take. Then write down the compound condition that would let you declare the third incident recovered.

<details>
<summary>Check your reasoning</summary>

The first request has a TLS trust or credential problem. Check the trust root, leaf purpose, server identity, and client credential. The second made it to the operation policy, which denies the reader's write by design. The third passed those gates. Check the configured peer path and peer availability. Recovery requires a good probe window and a read returning the expected value through the same authenticated client path.

</details>

For more questions and a place to record your evidence, use the [extended review](extended-review.md).

## After the extensions

If you did [Extend what you built](exercises.md#extend-what-you-built), answer these out loud or in writing, as you would to a reviewer:

1. Which decision in your extension would you defend, and what alternative did you reject?
2. What was the hardest bug, and how did you find it?
3. How do you know it works? Name the test or check that would fail if someone broke it tomorrow.
