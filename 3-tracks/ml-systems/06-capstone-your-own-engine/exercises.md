# Exercises · Your own inference engine

Two separate projects, without solutions. They're optional: the capstone is done when [its gate](gate/README.md) passes. Neither needs a GPU. Copy your finished workspace into a new directory for each, so that the original stays as it is.

## Exercise 1: an engine with its own process

After lesson 04, a step takes 8 ms alone and about 12 ms in the server. All threads of a Python process share one lock, so each client that's being written to can hold up the engine. Put the door and the desk's engine into two processes.

### What you hand in

- **`py/serve2.py`**, which starts both, and talks between them over a pipe or a Unix socket.
- **`py/check_serve2.py`**: the checks of lesson 02 and the chaos of lesson 03, for the new server.
- **`NOTES.md`**: steps and tokens per second for 1, 4, 16 and 32 people, before and after, each measured three times. Is it worth it for one person?

### Done when

1. For 40 people at once, all answers are the plain loop's.
2. If the engine's process is killed, every client that was being served gets an error in its stream, and no `[DONE]`. The door stays open, answers `503` until the engine is back, and never has to be restarted itself.
3. If the door's process is killed, the engine doesn't write on for people who are gone.
4. With 16 people, a step in the server takes at most a tenth longer than one in `crowd.py`.
5. A client that reads one byte a second slows down nobody else.

### Hints

What crosses the counter already? How many messages does a step for 32 people need, if you think about it? A pipe can fill up: who waits then, and may they?

## Exercise 2: replace a server without losing an answer

You have a new version. The old server is in the middle of 20 answers, and more people come every second. Write a small front that sends clients to one of two servers, and a script that swaps them.

### What you hand in

- **`py/front.py`**: passes requests on to the server that's in use, and streams the answers back as they come.
- **`swap.sh`**: starts a new server, waits until it's really ready, sends new clients there, and stops the old one when its last client is done.
- **`py/check_swap.py`**: 20 people ask without a pause while you swap five times.

### Done when

1. During five swaps, no answer is cut off, and nobody gets an error.
2. A hang-up reaches the engine through the front within a second. Check it with `/stats`.
3. If the new server never gets ready, the old one stays in use, and `swap.sh` says so and fails.
4. "Ready" means that it has written a word, and not only that the port is open.
5. If the old server isn't done after a minute, it's stopped anyway, and the script says how many answers that cost.

### Hints

When may a front ask another server after a failure, without the client noticing? What has it already sent by then? Remember the last client in `chaos.py`, and what `/healthz` said about it.
