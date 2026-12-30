# For the person who interviews you

> Give this page to a friend, or to an AI · 5 minutes to read

A round with somebody across the table is worth three alone. They don't have to be an engineer. Most of the job is to keep the time, to stay quiet, and to ask "why?".

## Before

1. Agree which round it is, and how long. The candidate must not know the question.
2. Draw one with [`draw.py`](README.md#draw-a-question), and open its page. For a design or a drill, read the hidden parts yourself.
3. Say how it works: "Think out loud, please. I'll interrupt you sometimes. That's not a bad sign."

## During

- **Say little.** If it's quiet for more than a minute, ask: "What are you thinking about?"
- **Don't help too early.** If they're stuck for five minutes, give the smallest hint that helps, and write down that you did.
- **Don't say whether it's right.** Ask "How would you find out?" instead.
- **At about half the time, change something.** For a design: open the change, or draw one. For code: take one of the follow-up questions.
- **Ask for the reason once more than feels polite.** "Why that one?" "What would make you choose the other?" "How do you know?"
- **Write down sentences they really say.** You'll need them in a moment.

## After

Take ten minutes. The candidate scores themselves first, and only then you, with the same sheet: [code](coding/README.md#the-score-sheet), [design](../system-design/scorecard.md) or [behavioural](behavioural.md#the-score-sheet). Talk about the line where your scores are furthest apart. For each score, read out the sentence that it's based on. One thing to practise until next time is enough.

## If an AI is the interviewer

That works well for follow-up questions, and badly for scores. It's too friendly, and it sometimes accepts an answer that's wrong. So use it to ask, and let the checkers, the hidden lists and your recording judge you.

Paste this, and the text of the question below it:

~~~text
You're interviewing me for a systems and infrastructure role. The question is below.

- Ask it, then wait. One question at a time, and never more than three sentences.
- Don't teach, don't praise, and don't tell me whether I'm right. Don't write code or
  give me the answer, even if I ask for it.
- When I claim something, ask how I know, what it costs, or when it would be wrong.
- After about 20 minutes, change one thing: ten times the load, a machine that dies, a slow
  dependency, or a requirement that falls away.
- When I say "time", stop. List what I claimed without a reason, and what I never mentioned.
  Quote my own sentences. Give no score.
~~~

Then check its list. If it says that you were wrong, find out whether you really were, with documentation or with a program. That's good practice, too.
