# Exercises · The guard

There are no solutions here. Each one tells you when you're done.

## 1. Prove the one bit

In [High assurance](../06-high-assurance/README.md), you wrote a model in TLA+. Draw the two halves, the wire, the way back, and a low side that can be started again at any time.

**Done when:** TLC checks "each frame arrives, in order, and none is lost without being counted", and finds a counterexample within seconds if the turn stays the same, and if the high side doesn't empty its pipes when it starts.

## 2. Survive a restart

If the high side is started again, its queue is gone. Give it a disk.

**Done when:** you kill it at twenty random moments, and no frame is missing. And your `DESIGN.md` says who can read that disk, what happens when it's full, and why you'd still switch it off in some factories.

## 3. Let the office check who wrote it

The office trusts the low side. Let the *high* side sign each frame, so that a taken-over low side can throw readings away, but can't invent any.

**Done when:** a low side that changes one value is found out by the office, and also one that sends yesterday's frame again. Write down how much the signature adds to what can leak. (A signature is a lot of bits that nobody can check for a hidden message. Which kind of signature leaves no choice to the one who signs?)

## 4. Measure the leak that you haven't calculated

`leak` counts what's *in* the frames. But time can carry something, too. Let a machine send either nothing or as much as it can, and try to see that on the low side, only from *when* the frames come.

**Done when:** you have a number in bits per second with a method behind it, or an honest "I couldn't find any with this method, and here's what I'd try next".

## 5. A real diode

Two machines, or two virtual ones, and UDP in one direction only: no way back, not even one bit.

**Done when:** you can say how many frames get lost, you've brought that down by sending more than you'd have to, and you can explain when you'd choose this over the bit.

## 6. In front of Switchyard

If you've built the [programmable edge proxy](../../cloud-and-network/04-capstone-programmable-edge-proxy/README.md) or have any other proxy, put it between the low side and the office.

**Done when:** the office can be moved to another address without touching the guard, and the proxy has *not* become a way around your "three bytes and not one more".
