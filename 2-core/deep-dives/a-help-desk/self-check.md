# Self-check · A help desk

Answer from memory, out loud or on paper. Then look. If you miss more than three, go back to the lessons in brackets.

1. Which index does PostgreSQL create for a foreign key, and what does that cost you when you delete something? (01)
2. Why does an unknown address take as long as a wrong password, and what would somebody learn if it didn't? (02)
3. You hash passwords slowly and session tokens quickly. Why isn't that a contradiction? (02)
4. When is a 404 right for a ticket that exists, and when is a 403? (03)
5. What does the table of rights notice that a normal test doesn't? (03)
6. Why does a bookmark need the number of the ticket, and not only the time? (04)
7. An agent and a customer search for the same word. Why do they need different queries? (04)
8. A form is sent twice. Who decides whether it's one wish or two, and how? (05)
9. What does the page's policy still do for you after somebody has used `innerHTML`? (05)
10. A page makes 100 queries of 0.1 ms each. Why does nobody find that by looking for slow queries, and where does it hurt? (06)
11. A server was away for one second, and a minute later it's still down. Tell the story. (06)
12. Bob has opened a transaction and reads nothing. Why does somebody else's queue get slower? (07)
13. Fewer agents were allowed to search at once, and more of them got an answer. Why? (07)

<details><summary>Answers</summary>

1. None. The primary key that it points to has one, but the column with the reference doesn't. So for each deleted row, PostgreSQL reads the whole other table to find what points to it.
2. Because it checks the password against a hash that belongs to nobody. Without that, the time says who has an account, and an attacker needs to try passwords only on those.
3. A password can be guessed, so each guess has to cost something. A token has 130 random bits, so guessing is hopeless anyway, and it's checked with every request.
4. 404 for somebody who may not even know that it exists. 403 for somebody who sees it, but may not do this with it.
5. A route that nobody has thought about. The test fails because there's no decision.
6. Several tickets can have the same time. With only the time, the rest of them would be skipped, or shown twice.
7. The agent's query begins with the word and finds tickets. For a common word that's everybody's comments. The customer has few tickets, so it's faster to begin with those and look for the word in them.
8. The sender. It gives each wish a key, and the database keeps one row per key.
9. It doesn't let the script run, and it doesn't let anything be sent to another host. The page still looks broken. But nobody's session is used.
10. Each single one is fast. The time is in the travelling between them: in a data centre, 100 journeys of half a millisecond each. You find it when each request says how many queries it has made.
11. All clients try again at once. The server works on answers for clients that have given up already and have asked again. So it's fully busy, and nobody gets an answer in time. It ends when the clients wait longer and by chance, or when the server drops work that nobody waits for.
12. PostgreSQL has to keep every row version that Bob could still see. The queue leaves a dead row with every job, and each claim steps over all of them.
13. Eight searches share two cores. All of them are slower than the time limit, so all the work is thrown away. One at a time is done in time.

</details>
