# Exercises · Threat modelling

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) passes.

## Exercise 1: something that you use

Take a thing that you use every day, and that you didn't build: the lock of your building, a parcel service, or how your family shares photos.

### What you hand in

- **A drawing** with zones and borders, on paper.
- **Twelve threats** as stories, with a rank and a decision for each.
- **One page** for somebody who isn't an engineer: the two things that they should change this week, and what they needn't worry about.

### Done when

1. Somebody else understands the page without asking you.
2. At least three of your threats need no computer.
3. You've accepted something that sounds frightening, and can say why.

### Hints

Don't try anything on it that isn't yours. This exercise is about thinking. Who has a key, and who had one last year? What does it cost to be let in by being friendly?

## Exercise 2: the metadata service

Core 08's gateway in front of `metad` has a threat table with five rows, in a lesson.

### What you hand in

- **Your tool, working there**: the facts of a program that talks over Unix sockets and uses certificates. Which calls open those?
- **A model** for the gateway, the peers and the certificate authority.
- **`NOTES.md`**: what the five rows had missed, and one attack that you tried.

### Done when

1. A new command on the socket is noticed.
2. Each of the five old rows is in the model, with a test that fails when its protection is gone.
3. You've found something that isn't in the table, or you can say why you're sure that there's nothing.

### Hints

Who may open the socket? What does the gateway know that the peers don't? A certificate that's still valid belongs to somebody who left last week. Which letter is that?

## Exercise 3: a tool for a team

One file works for one service. A company has forty.

### What you hand in

- **A page for all services**, made from their models: what's accepted, by whom, and what's over soon.
- **A comment for a change**: when somebody adds a route, the tool writes under their pull request which questions are open, and nothing else.
- **`NOTES.md`**: how you'd get forty teams to use it, and what you'd do about a team that accepts everything.

### Done when

1. A change without new facts gets no comment at all.
2. The page shows a risk 30 days before its date.
3. Three people have used it, and you've changed something because of what they said.

### Hints

A tool that talks too much is switched off within a week. What's the least that it has to say? Whose name should be next to an accepted risk: the one who wrote it down, or the one who may decide?
