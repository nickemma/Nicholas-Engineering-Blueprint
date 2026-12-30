# Self-check · Finding bugs

| Lesson | Explain from memory |
|---|---|
| 01 | What does a fuzzer keep, and why? What did the counters change, compared with trying blindly? |
| 02 | Why doesn't a checksum stop an attacker? Why does it stop a fuzzer, and what do you do about that? |
| 03 | What's an oracle? What can happen if two programs read a message in different ways? |
| 04 | How do you get from thousands of crashes to a few bugs? When does grouping by place go wrong? What's slippage? |
| 05 | Which mistakes does ASan miss, and which do the compiler's protections miss? What does Miri not tell you? |
| 06 | Why does no tool notice that Bob reads Ada's job? Where do you check an address, and why there? |
| 07 | When is a hole closed? What are two reasons why a test fails, and it still means nothing? |

## Rebuild it from memory

Draw the way of a message from a stranger to your worker. At each step, write down what could go wrong, and which oracle would notice.

Then take a function that you've written this month, and that reads something from outside. Write one sentence that begins with "whatever they send, it never…". Turn it into a test with random inputs. How long did it take, and what did it find?

Last, a conversation. A colleague says: "We've run the scanner, and it's green." Which three questions do you ask? What would you like to see instead of the green light?

Check the oracles with [lesson 03](lessons/03-two-parsers-one-message.md) and [lesson 06](lessons/06-holes-without-a-crash.md), and the conversation with [lesson 07](lessons/07-close-it-for-good.md).
