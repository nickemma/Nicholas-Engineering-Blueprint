# Exercises · Identity and access

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) passes.

## Exercise 1: who can become whom, for real

Take a system that you know from the inside: your own cloud account, your home server, or the repository with its pipeline that you work in. Only look at what's yours.

### What you hand in

- **`world.json` for this system**: who exists, and which rights turn somebody into somebody else. At least fifteen arrows.
- **`never-ways.txt`** with at least ten pairs, and the output of `reach` for each.
- **`NOTES.md`**: the shortest way that surprised you, and which arrow you'd cut.

### Done when

1. You've gone at least one of the ways yourself, in a test account, and it works as the tool said.
2. You've cut one arrow, and nobody's work has stopped.
3. You can name two arrows that your list may still be missing.

### Hints

Who can change the pipeline's file? Who can approve their own change? Who reads the mailbox that the password resets go to? The arrows that people forget are the ones that no policy language knows.

## Exercise 2: rules from what happens

Billing's role was written by hand. Is it too large? You can find out from what it really does.

### What you hand in

- **A log of every decision** of the broker and the policy, in a form that a program can read.
- **A tool** that reads two weeks of it (make them up, with a pattern) and proposes a smaller policy.
- **A comparison** of the old policy and the new one, as the table of lesson 02 shows them.

### Done when

1. The proposal allows all that was used, and `never.txt` still holds.
2. A job that runs only on the last day of the month isn't locked out, or your tool warns about it.
3. An attacker who has been busy during those two weeks doesn't get their rights confirmed. Say how you'd notice.

### Hints

"Never used" and "not needed" aren't the same. The restore of a backup is a right that's hopefully never used.

## Exercise 3: a way back in

Ada loses her only device. Build the way back into the door.

### What you hand in

- **The way back** in `cmd/door`, with whatever it needs: codes on paper, two colleagues, a waiting time, or something of your own.
- **A threat model** of it, in the form of [Threat modelling](../01-threat-modelling/README.md).
- **Tests** that show each attack from your model, and that it fails.

### Done when

1. Ada gets in again without anybody touching the server's memory.
2. Somebody who has her mailbox, but not her, doesn't get in.
3. Ada hears about it at once if somebody else tries, and she can stop it.

### Hints

Every way back is a second front door. Ask of yours: is it at least as strong as a passkey against somebody who can write a convincing message?
