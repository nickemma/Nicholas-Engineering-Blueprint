# Containers from the kernel up · Exercises

This page has three exercises, and none has solution code. They extend the `runbox` crate you built, so work on a branch:

~~~bash
cd ~/switchyard-runtime
git switch -c extend/runbox
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes. Run the gate again when you finish an exercise: your changes must not break any check or let a negative control pass. The numbers come from the reference, on one laptop.

## Exercise 1: join a running container (about 4 hours)

1. **What you're doing:** adding `rb exec PID PROGRAM [ARGUMENT...]`, which runs one more program in a container that's already there. It's the first thing people reach for when a container misbehaves. It's also a second way in, and a careless one is a way around every lock you've built.
2. **The finished result:**
   - `rb exec` takes the process ID of the container's first process, as you see it from outside. The new program sees the same files, processes and network as the first one, with the same environment.
   - It counts against the same limits.
   - It has the same capabilities, the same `no_new_privs` and the same filter.
   - It ends with the program's exit code, or with 125 if there's no such process.
3. **A sample session.** `box` is the child of the running `rb`, found with `pgrep -P`:

   ~~~text
   $ rb exec $box sh -c "ps; grep -E \"CapEff|Seccomp:\" /proc/self/status"
   PID   USER     TIME  COMMAND
       1 root      0:00 sleep 60
       2 root      0:00 sh -c ps; grep -E "CapEff|Seccomp:" /proc/self/status
       3 root      0:00 ps
   CapEff:      00000000000004fb
   Seccomp:     2
   # the copy that forgets the locks
   CapEff:      000001ffffffffff
   Seccomp:     0
   ~~~

4. **Done when:**
   1. A test compares all seven namespaces of the new program with those of process 1.
   2. A test compares the lines `Cap…`, `NoNewPrivs` and `Seccomp` in `/proc/self/status` with those of process 1. It must fail when you leave out the locks.
   3. With `--pids 6`, a program started through `rb exec` is refused the process that would be one too many.
   4. Your note says why you join the cgroup *before* you change namespaces.
5. **The trap to know about:** the locks belong to a process and aren't part of the container. A program that joins has none of them until you put them on. In the sample, the copy without them has all 41 capabilities and no filter, inside a container that looks locked. The reference's other three tests passed on that copy.
6. **Stretch goal:** press Ctrl-C, or kill `rb exec` itself. What happens to the program it started? Decide what should happen, and make it so.
7. **Hints:** lesson 01 for the pidfd, lesson 07 for `join_network`, lesson 08 for the order of the locks. `setns` takes a pidfd and several flags at once. A new PID namespace only counts for your *children*, so you need one more `fork`. The list of steps from `start.rs` has most of what the child must do.

## Exercise 2: throw away what nobody needs (about 4 hours)

1. **What you're doing:** adding `rb prune`. Lesson 05 ended with a store that only grows. Every time a tag moves to a new image, the old one stays on your disk, and nobody can use it by name any more.
2. **The finished result:**
   - `rb prune` removes the layers and downloads that no tag in the store needs, and says how much space that was.
   - It never takes a layer from a running container, even if its tag has moved on since.
   - It also removes parts of downloads that never finished.
3. **A sample session.** The store has `alpine:3.21` and `alpine:3.22`. The name of the first was removed from `names/`, and a container of the second is running:

   ~~~text
   before: 2 layers, 8 blobs
   10.9 MB freed
   after: 1 layers, 4 blobs
   3.22.8
   ~~~

   The last line is the version file, from a container that was started after the clean-up.
4. **Done when:**
   1. A test pulls a tag, moves it to another image, pulls again and prunes. One image is left, and it still runs.
   2. A test does the same while a container of the *old* image is running, and that container can still read its files.
   3. After that container has ended, the next `rb prune` removes its layers too.
   4. Your note says what you do with images that were pulled by digest. They have no name in the store. The reference removes them unless they're running.
5. **The trap to know about:** the reference's broken copy looks only at tags. The running container isn't killed, and that makes it worse: its shell goes on, and then says `sh: 1: cat: not found`. The program was in memory already, and its files are gone.
6. **Stretch goal:** find the race. One `rb` has looked up its layers and is about to stack them, while another one prunes. The lock on `containers/` can help you, but what must the first one check after it has got the lock?
7. **Hints:** lesson 05 for the tree of digests: start from each name and mark all that you can reach. A tag may point to an index, and that needs to stay as well. Lesson 06 for the locks. A container's directory is a good place to write down which layers it uses.

## Exercise 3: download several layers at once (about 3 hours)

1. **What you're doing:** `rb pull` fetches one layer after the other. An image has many, and much of the time goes into waiting for an answer. Fetch up to four at a time.
2. **The finished result:**
   - Four threads share the list of missing layers.
   - The layers come back in the order of the manifest, whichever arrives first.
   - Everything from lesson 05 still holds: checked digests, continued downloads, and a store that works after a failure.
3. **A sample session.** A made-up registry waits 300 ms before it sends each layer, and the image has eight:

   ~~~text
   one at a time    2.8 s
   four at once     0.77 s
   ~~~

   A real connection is less clear, because four downloads share it. On the reference's slow one, pulling Redis took 113 s and 100 s before the change, and 76 s after it. That's one run, on a line that changes by the minute, and it proves nothing.
4. **Done when:**
   1. A test counts how many downloads the registry sees at the same time, and requires exactly four.
   2. The same test requires the layers in the right order.
   3. A test pulls an image that has the same layer more than once, and the registry is asked for it only once.
   4. If one layer fails, the others have ended before `pull` returns. Say in your note why that matters for the lock on the store.
5. **The trap to know about:** the same layer can be in an image twice, and an empty layer often is. In the lesson's code, the second one was already there when its turn came. With threads, both start at the same time and write to the same `.part` file. The reference's broken copy said `it sent 4096 bytes instead of 2048`. The check held, and the pull still failed.
6. **Stretch goal:** start with the biggest layer. Work out on paper when that helps, and then make a registry that shows it.
7. **Hints:** `std::thread::scope` lets threads borrow from the function they're started in. The compiler will object to one field in `Registry`, and it's right.

Compare your work with the [reference evidence](evidence/README.md) for the module itself.
