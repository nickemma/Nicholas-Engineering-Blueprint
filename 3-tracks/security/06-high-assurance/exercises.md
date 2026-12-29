# Exercises · High assurance

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) passes.

## Exercise 1: a key that comes back

Bo's key was revoked by mistake, and Bo is on the telephone. Somebody wants an "undo". It sounds harmless. But now a key can be good, dead, and good again, and old messages about it may still be on their way.

### What you hand in

- **A promise** for a key that can come back, as code that looks at a history. First decide what a check may say while an undo is on its way.
- **The model with `Restore`,** and with a node that hears "forget it" late: after the key is good again, or after the *second* revocation.
- **The code,** compared with the model.

### Done when

1. TLC has shown you at least one order that you hadn't thought of. Write it down in sentences.
2. The situations that make it hard are in `seen.py`.
3. You can say what it costs to have "undo" at all, and whether a new key for Bo would've been the better answer.

### Hints

"Dead" and "good" aren't enough any more. A number that only grows says which news is newer.

## Exercise 2: four eyes

Money is paid out if two different people have said yes. Anyone may take their yes back until it's paid. And the button is pressed twice, because the network is slow.

### What you hand in

- **Five questions** about which two colleagues would disagree, with your decisions.
- **A model** with three people, one payment, and messages that arrive twice or late.
- **An assurance case** on one page, for somebody from the bank.

### Done when

1. Your model finds the payment that goes out twice, and the one that goes out with a yes that had been taken back.
2. You've said "never happens" about four situations, and TLC has proved you wrong each time.
3. Someone who isn't a programmer has read the case and has asked a question that you couldn't answer. It's in there as a doubt now.

### Hints

Who is "two different people" if somebody has two accounts? That isn't a question for the model. It's an assumption.

## Exercise 3: a case for something old

Take a piece of code that you've known for a year, and of which you're "quite sure". Not more than two hundred lines.

### What you hand in

- **Its promise,** in two sentences.
- **The tree,** with the tests that it already has as evidence. For each test, a mistake that turns it red.
- **All assumptions** that you find in an hour.

### Done when

1. At least one test stayed green with the mistake in it. (If not, make worse mistakes.)
2. You've shown the case to the person who wrote the code. If that's you, wait a week.
3. You've decided whether it was worth it, and say why, with numbers: hours, holes, and what one hole would cost.

### Hints

Assumptions hide in words like "only", "always", "first" and "of course".
