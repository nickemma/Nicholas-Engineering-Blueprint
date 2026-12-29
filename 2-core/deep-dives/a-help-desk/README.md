# Deep dive · A help desk

> Optional, after [Core 03 Docker and Postgres](../../03-docker-and-postgres/README.md) · Time: about 2 weeks at 12–15 hours a week · Status: ready

## What you'll build

An ordinary application, from the tables to the page: customers write tickets, and agents answer them. In Go, with PostgreSQL and one small web page without a framework.

Then you'll break it the way real applications break. A hundred queries where one is enough. A list that's slow only for the new agent. A one-second restart that turns into an outage. And at the end, a search box that brings Switchyard to its knees, because both live in the same database.

This isn't a course in web development. You'll learn what applications do to the systems underneath them, and you'll have felt it from both sides. On the route to infrastructure work, you can leave it out. If you want to build applications for a living, or work closely with people who do, don't.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| # | Lesson | What you'll build and check |
|---|---|---|
| 01 | [Tables that belong together](lessons/01-tables-that-belong-together.md) | Three tables with foreign keys, a store, an API, and a database for every test. Deleting one ticket reads a million comments, until you see why. |
| 02 | [Who are you?](lessons/02-who-are-you.md) | Passwords with Argon2id, sessions, a cookie with every protection. 200 logins at once take almost 3 GB, or 150 MB. |
| 03 | [Who may see what?](lessons/03-who-may-see-what.md) | One rule in one place, and a table of all routes and all kinds of people that a test walks through. |
| 04 | [Lists that stay fast](lessons/04-lists-that-stay-fast.md) | Bookmarks in place of page numbers, and a full-text search. You'll measure for whom it's slow. |
| 05 | [A page that people use](lessons/05-a-page-that-people-use.md) | A page with a policy, forms that can be sent twice, and two agents who change the same ticket. |
| 06 | [Break it as real apps break](lessons/06-break-it-as-real-apps-break.md) | Five faults: see it, find it, repair it, and keep it away with a test that counts queries, blocks and bytes. |
| 07 | [Good neighbours](lessons/07-good-neighbours.md) | Switchyard's queue next door: a forgotten transaction, eight people who search, and what limits can and can't do. |

## The gate

Agents want to write notes to each other, on a customer's ticket. The customer must never find out that such a note exists: not from the ticket, not from a count, not from the order of a list. No lesson shows you how. Then your tests have to notice sixteen mistakes, and the lessons' tests miss six of them.

[Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Add a table, a route and a form, with a test for who may use it, and find a query that's missing an index. |
| Intermediate | Say what a page costs in queries, blocks and bytes, and keep it that way. Explain what happens when a request arrives twice, or when two people change the same thing. |
| Senior | Say what an application does to its neighbours before it moves in, choose between limits, a queue and a second server, and find the ways in which a secret leaks although nobody shows it. |

## Practice

- Three projects of your own. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
- The same database, much deeper: [Postgres in depth](../../../3-tracks/storage-engines/01-postgres-in-depth/README.md)
- The same questions about access, for machines: [Tenancy and abuse control](../../../3-tracks/shared-units/tenancy-and-abuse-control/README.md)
