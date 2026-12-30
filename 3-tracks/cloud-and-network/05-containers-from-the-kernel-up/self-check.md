# Containers from the kernel up · Self-check

Write an answer before reopening the lessons.

1. Between `clone3` and `execve`, the new process may not allocate memory. Why? And why did a test with 200 starts and busy threads not notice when it did?
2. How does the parent find out that `execve` *worked*, when a successful `execve` never returns?
3. `docker stop` takes ten seconds for some containers. What's special about their process 1?
4. Draw the moment just after `pivot_root`. Where does an absolute path lead, and where does a relative one? What do you use that for?
5. Two containers end with 137. How do you find out which one ran out of memory?
6. A service has a limit of one processor and uses half of it on average. Its p99 is 13 times worse than without the limit. Explain it with numbers.
7. A container's `memory.current` is almost at its limit. When is that harmless, and where do you look?
8. An archive contains a link `out -> /tmp/victim`, and then a file `out/new`. Why can't you find this attack by checking the string `out/new`? Who can?
9. A layer has two digests. What is each one for, and which one names the unpacked directory?
10. The registry is down and a hundred servers restart. Which of them can start their containers, and why?
11. An image's third layer deletes a file of 500 MB from the first. How big is the image, and what is in the third layer?
12. `rb` is killed with `kill -9`. Say what happens to the container, its files, its cgroup and its network helpers, and who takes care of each.
13. A process holds two sockets that belong to different networks. How did it get them, and what's that good for?
14. Why is `0.0.0.0` a dangerous default for a published port? And why shouldn't clients seem to come from `127.0.0.1` in the container?
15. Your filter refuses a call. When is "not permitted" the right answer, and when is "no such call"? Which one broke `clone3`?
16. You remove the read-only mounts in `/proc`, and the test still passes. What does that tell you about the test?
17. A directory was open when you started the container. Which of your locks stop the program from using it, and which don't? Why?
18. Ten bugs are planted, and the check from outside finds eight. Which kind does it miss, and how do you test for those?

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Your service moves from a machine with 8 processors to one with 64. Its limit is still one processor, and it uses half of that on average. Suddenly it's much slower. Why?

<details>
<summary>One good answer</summary>

The limit is really a budget of time: 100 ms of work in every 100 ms. Many programs start one thread for each processor that they *see*, and a container sees all 64. If they all get to work, the 100 ms are used up after less than 2, and then everybody stands still until the next period. The average looks harmless, and p99 is terrible. In the [evidence](evidence/README.md), p99 went from 16 to 209 ms for a service that needed half its limit, on a much smaller machine.

Tell the program how many threads it may have, or let it read its limit and not the number of processors. The counter for throttled periods proves it. A higher limit helps as well, but then you're paying for threads that nobody needed. [lesson 03](lessons/03-limit-what-it-uses.md)

</details>

**2.** A dangerous bug is found in a base image. The publisher has fixed it, and the tag `3.22` points to the new one. You have 40 images that are built on it, and 200 running containers. Which of them are safe now?

<details>
<summary>One good answer</summary>

None. A tag is only a name in the registry. The 200 containers run from layers that were unpacked long ago. Your 40 images contain the old layer, and will do so until you build them again. And whoever starts one by digest gets exactly the old one, which is what a digest is for.

So: build the 40 again on the new base, take down their new digests, and replace the containers. Then prove it. Ask every running container for the digest of its image, and look for the old base layer among them. That's the moment when you're glad to have digests: with tags alone, you couldn't even say what's running. [lesson 05](lessons/05-pull-an-image-by-digest.md), and [lesson 06](lessons/06-stack-the-layers.md) for shared layers.

</details>

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
