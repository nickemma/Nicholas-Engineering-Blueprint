# Interview practice

> Rounds you can take today, against the clock, with a way to know how it went

Knowing something and showing it to a stranger in 45 minutes are two different skills. The lessons teach the first one. This folder is for the second.

You don't need to finish the Blueprint first. Start with one round a week from Core 01 on, and do more when interviews are near.

## What to expect

Most systems and infrastructure roles ask for these. Ask your recruiter which ones, how long they are, and in what order.

| Round | They want to see | Practise it here |
|---|---|---|
| **Coding**, algorithms | You recognise the pattern, and your code is right at the edges | `draw.py dsa`, from the [pattern guides](../dsa/README.md) |
| **Coding**, practical | You can build something small that works while others use it at the same time | [Four rounds with a checker](coding/README.md), and one that's worked through |
| **System design** | You find the hard part, choose with numbers, and change your mind when the facts change | [Eight trade-off drills](design-drills.md), then the [40 prompts](../system-design/README.md#tracks) |
| **Behavioural** | You take responsibility, and you know why you did what you did | [Six stories and the second question](behavioural.md) |

## Draw a question

If you choose the question, you already know the topic, and half of the work is done. So let the dice choose:

~~~bash
python3 interviews/draw.py dsa --upto 9    # a problem, without the name of its pattern
python3 interviews/draw.py code            # a practical round
python3 interviews/draw.py drill           # a 15-minute trade-off
python3 interviews/draw.py design          # a 45-minute design, with a change for the middle
python3 interviews/draw.py behavioural     # three questions
~~~

`--upto 9` leaves out the patterns after guide 09. Each draw ends with a `--seed`, so that a friend can get the same one.

<!-- run: cd "$BLUEPRINT_ROOT" && for kind in dsa code drill design behavioural day; do for seed in 1 2 3 4 5 6 7 8; do python3 -B interviews/draw.py $kind --seed $seed > /dev/null || exit 1; done; done -->

## One week of practice

About five hours beside your lessons:

| Day | Do | Time |
|---|---|---|
| 1 | An algorithm problem, drawn | 45 min, and 15 to look back |
| 2 | A practical round | 60 min, and 30 to finish it |
| 3 | Two drills | 40 min |
| 4 | One story: write it, tell it, answer the second question | 45 min |
| 5 | A whole design, or the round where you were weakest | 60 min |

After each one, write down the **earliest** point where it went wrong, and [what type of miss it was](../system-design/interview-rehearsal.md#sort-each-miss). The type that comes up most is what you practise next week.

## The interview day

Do this at least once before a real one, and best with [somebody who asks the questions](interviewer.md). It's exhausting, and that's the point: the last round is taken by a tired person.

~~~bash
python3 interviews/draw.py day
~~~

| Time | Round |
|---|---|
| 0:00 | Practical coding, 60 min |
| 1:15 | Algorithms, 45 min |
| 2:15 | System design, 45 min |
| 3:15 | Behavioural, 45 min |
| 4:15 | Score all four. No scoring in between |

Use the score sheet of each round: [code](coding/README.md#the-score-sheet) for both coding rounds, [design](../system-design/scorecard.md) and [behavioural](behavioural.md#the-score-sheet).

**You're ready** when you get a 3 on every line, on two interview days with different questions. One good day can be luck.

## Did you understand it, or only finish it?

A round that you've passed says little if you'd seen it before. These three checks take ten minutes each and are harder to fool:

1. **A week later**, without your notes: say in two minutes how your solution works, and where it would break first.
2. **Change one thing** and say what follows. Every round has its follow-up questions for that.
3. **Explain it to somebody** who doesn't know the subject. Where you begin to say "basically" and "it just", you've found the gap.

If one of them fails, go back to the lesson behind it and not to the next question. Each drill says where you built it.

## What this can't do

Nobody here can promise you a job, or tell you what a certain company asks. The scores are your own, so they're only as honest as you are. A real person across the table finds more than any checker, so ask one early. For how to look for roles and how to prepare for one company, see [careers](../career.md) and the [rehearsal page](../system-design/interview-rehearsal.md#practising-for-a-specific-company).
