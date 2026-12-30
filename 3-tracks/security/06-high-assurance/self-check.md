# Self-check · High assurance

| Lesson | Explain from memory |
|---|---|
| 01 | Why does a promise need two halves? What may a check say while a revocation is on its way? |
| 02 | Why is a check three moves in the model, and not one? How can a model keep every promise and prove nothing? |
| 03 | Why is one step from each position enough? Which three kinds of mistakes does the comparison not see? |
| 04 | What makes something evidence? Why did a sleeping laptop break a promise that a model checker had proved? |

## Rebuild it from memory

Take a pen and write the steps of `Check` in one column and the steps of `Revoke` in another. Now draw the two bad orders from lesson 02 as lines between them. Next to each one, write the line of code that prevents it.

Then draw the tree of the case: the promise on top, four claims below it, and what runs at the bottom. Mark the place where you'd attack it yourself.

Last, a conversation. A customer from a hospital asks: "Is your product FIPS certified, and can you guarantee that a revoked key doesn't work any more?" Give an answer that's true, that they can understand, and that doesn't scare them away. What do you offer to show them?

Check the orders with [lesson 02](lessons/02-every-order-at-once.md), the blind spots with [lesson 03](lessons/03-the-code-and-the-model.md), and the tree and the conversation with [lesson 04](lessons/04-an-argument-that-can-be-attacked.md).
