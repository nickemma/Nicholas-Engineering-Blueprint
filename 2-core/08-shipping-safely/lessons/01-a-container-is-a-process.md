# 01 A container is a process

> Module: Shipping safely · Time: ~5 h · Builds on: [00 Before you start](00-before-you-start.md)

## The problem

Three things confuse almost everyone the first time they run their service in containers. Inside the container, `ps` shows two processes, where the host has hundreds. The service is killed for using too much memory on a machine with 64 GB free. And `docker stop` takes exactly ten seconds every time, then kills the service without a clean shutdown, even though the service handles SIGTERM perfectly well when you run it yourself.

All three make sense once you stop thinking of a container as a small virtual machine. There's no second kernel and no hidden computer. A container is an **ordinary Linux process** that the kernel shows a restricted view of the system (namespaces) and holds to a budget (cgroups), started from a bundle of files and settings (an image). Every tool you used in Core 06 to look at processes still works on it.

In this lesson you build a container's pieces by hand, without Docker, and watch each one do its job. Kubernetes, in the shared unit after the core, is built entirely on these same pieces.

## The mental model

~~~text
image configuration --> runtime starts a process
                         |-- namespaces: the process's view
                         |-- cgroup: accounting and limits
                         +-- root filesystem and working directory
~~~

| Piece | Changes | Example |
|---|---|---|
| **PID namespace** | Which process IDs it can see; it may be PID 1 | `ps` lists only its own processes |
| **Mount namespace** | Which filesystems it sees | Its own `/proc`, its own root |
| **UTS namespace** | Its hostname | `hostname` says `ship-lab` |
| **User namespace** | Which user IDs it has inside | "root" inside, an ordinary user outside |
| **cgroup** | How much it may use, and the counting of it | At most 8 processes, or 512 MB |
| **Image** | Its files and default settings | User, entrypoint, arguments, working directory |

These are separate controls. A process can join a cgroup without changing namespaces, or get a new namespace with no limits at all. A container runtime such as Docker just sets all of them up at once.

## The pattern

**Isolation and limits are kernel settings on a process.** When something behaves differently in a container, ask which of these controls is responsible: a namespace (it sees different things), a cgroup (it's being limited or counted), or the image (it starts with different files or settings). Then check that control directly, from `/proc` and `/sys/fs/cgroup`.

## Build it

### Step 1: The host's view

Every process's namespaces and cgroup are visible in `/proc`:

~~~bash
readlink /proc/self/ns/pid /proc/self/ns/mnt
cat /proc/self/cgroup
stat -fc '%T' /sys/fs/cgroup
~~~

~~~text
pid:[4026532234]
mnt:[4026532230]
0::/lab/session
cgroup2fs
~~~

Your numbers and path will differ. These captures ran inside a lab container, whose cgroup is `/lab/session`, as step 3 explains. Each namespace has an ID (`pid:[4026532234]`): two processes with the same ID share that view. `/proc/self/cgroup` shows the process's place in the cgroup tree, and `cgroup2fs` means this machine uses **cgroup v2**, the single unified tree that current Linux distributions and Kubernetes use. [Reference capture](../evidence/01-linux.txt)

### Step 2: The same command, with a new view

> **Run locally.** This needs a host that allows unprivileged user namespaces (most Linux distributions and WSL 2 do). The capture below ran in a lab container.

`unshare` runs a command in new namespaces:

~~~bash
hostname
ps -o pid,ppid,comm -e
unshare --user --map-root-user --pid --fork --mount-proc --uts sh -c '
  hostname ship-lab
  hostname
  ps -o pid,ppid,comm -e
  readlink /proc/self/ns/pid /proc/self/ns/mnt
'
hostname
~~~

~~~text
ca335e8f657f
    PID    PPID COMMAND
      1       0 bash
     10       1 su
     11      10 bash
     29      11 ps
ship-lab
    PID    PPID COMMAND
      1       0 sh
      4       1 ps
pid:[4026532307]
mnt:[4026532304]
ca335e8f657f
~~~

Read the flags against the table:

- `--user --map-root-user` makes a **user namespace** in which you're root. You can now create the other namespaces without being root on the host.
- `--pid --fork` makes a new **PID namespace** and forks, so the `sh` inside is its first process: **PID 1**.
- `--mount-proc` makes a **mount namespace** and mounts a fresh `/proc` in it, so `ps` (which reads `/proc`) sees only this namespace's processes.
- `--uts` makes a **UTS namespace**, so `hostname ship-lab` changes the name only inside it. The host's hostname, printed before and after, never changed.

Two processes, new namespace IDs, its own hostname: that's most of what a container is. If `unshare` says `Operation not permitted`, your host blocks unprivileged user namespaces. Use a lab VM that allows them, and note the restriction.

### Step 3: Count processes in a delegated cgroup

> **Run locally.** This needs a cgroup v2 subtree that you own (a **delegated** subtree) with the pids controller enabled. On systemd hosts, `systemd-run --user --scope -p Delegate=yes bash` gives you one; on a managed host, ask its owner. The capture ran in a lab container where `/sys/fs/cgroup/lab` was delegated to the lab user.

A **cgroup** is a directory in `/sys/fs/cgroup`. Its files are its settings and counters. Making a directory makes a group, and writing a process ID into `cgroup.procs` moves the process in. **Delegation** means a subtree belongs to your user, so you can create and limit groups inside it without root. Kubernetes and Docker are given one by systemd for the same reason. Set `delegated` to your subtree:

~~~bash
(
  set -eu
  group="$delegated/ship-lab-$$"
  mkdir -- "$group"
  trap 'rmdir -- "$group"' EXIT
  printf '8\n' > "$group/pids.max"
  sh -c '
    printf "%s\n" "$$" > "$1/cgroup.procs"
    read -r current < "$1/pids.current"
    read -r limit < "$1/pids.max"
    printf "inside: %s task(s), limit %s\n" "$current" "$limit"
    cat /proc/self/cgroup
  ' sh "$group"
  cat "$group/pids.current"
)
~~~

~~~text
inside: 1 task(s), limit 8
0::/lab/ship-lab-12
0
~~~

The inner shell moved itself into the new group, which then counted exactly one task (itself) against a limit of 8. When it exited, the count dropped to 0, and the `trap` removed the empty group. The outer shell never moved: cgroup membership belongs to each process.

### Step 4: Hit the limit

A limit only matters when something reaches it. Run four processes' worth of budget and try for five:

~~~bash
(
  set -u
  group="$delegated/ship-limit-$$"
  mkdir -- "$group"
  trap 'printf "1\n" > "$group/cgroup.kill"; sleep 0.2; rmdir -- "$group"' EXIT
  printf '4\n' > "$group/pids.max"
  bash -c '
    printf "%s\n" "$$" > "$1/cgroup.procs"
    for n in 1 2 3 4 5; do
      if sleep 30 >/dev/null 2>&1 & then
        printf "started sleep %s\n" "$n"
      fi
      read -r current < "$1/pids.current"
      printf "  tasks counted: %s\n" "$current"
    done
  ' bash "$group" 2>&1 | grep -v "retry"
  printf "events: "; cat "$group/pids.events"
)
~~~

~~~text
started sleep 1
  tasks counted: 2
started sleep 2
  tasks counted: 3
started sleep 3
  tasks counted: 4
bash: fork: Resource temporarily unavailable
events: max 5
~~~

With the shell and three sleeps, the group held 4 tasks, its limit. The next `fork` was refused by the kernel ("Resource temporarily unavailable"), and bash gave up the loop. `pids.events` counted 5 refusals, because bash retried before failing. Nothing on the host was short of processes; this group was. That's the "killed with 64 GB free" puzzle: a container's memory limit (`memory.max`) works the same way, and when it's reached the kernel's OOM killer picks a process **in that group**. `cgroup.kill` in the cleanup kills every process in the group at once.

### Step 5: What PID 1 must do

In step 2, `sh` was PID 1 in its namespace. PID 1 is special: the kernel doesn't apply default signal actions to it. A signal it has no handler for is simply ignored. Check that, in a new PID namespace:

~~~bash
unshare --user --map-root-user --pid --fork --mount-proc sh -c '
  echo "I am PID $$"
  kill -TERM $$
  echo "still running after SIGTERM to PID 1"
  sleep 1 &
  wait
  trap "echo got SIGTERM, shutting down; exit 0" TERM
  kill -TERM $$
  echo "not reached"
'
echo "exit $?"
~~~

~~~text
I am PID 1
still running after SIGTERM to PID 1
got SIGTERM, shutting down
exit 0
~~~

Without a handler, SIGTERM did nothing. With one, it ran the handler and exited cleanly. That's the ten-second `docker stop`: Docker sends SIGTERM, a PID 1 that never set up a handler ignores it, and after ten seconds Docker sends SIGKILL, which can't be ignored, and there's no clean shutdown. PID 1 has a second job, too. When any process in the namespace exits and its parent has gone, PID 1 inherits it and must collect its exit status (**reap** it), or it stays as a zombie. Core 01's Go service handled SIGTERM itself, so it's a fine PID 1 for itself. A shell script that starts children usually isn't: use `exec` to replace the shell, or a small init such as `tini` (`docker run --init`).

### Step 6: Read an image's process settings

> **Run locally.** Use the Switchyard image you built in Core 03 and a Docker engine.

An **image** is a set of filesystem layers plus a configuration that says how to start the process. Inspect the configuration:

~~~bash
docker image inspect --format '{{json .Config}}' "$switchyard_image" | python3 -m json.tool
~~~

~~~text
{
    "User": "65532:65532",
    "Env": [
        "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    ],
    "Entrypoint": [
        "/switchyard"
    ],
    "WorkingDir": "/",
    "Labels": {
        "com.docker.compose.project": "c03-gate-1000-1592308",
        "com.docker.compose.service": "api",
        "com.docker.compose.version": "5.3.1"
    }
}
~~~

These are the image's half of the deal: run `/switchyard` as user 65532 (a conventional "nonroot" ID with no account and no privileges) in `/`. The labels were added by Docker Compose when it built the image. Everything from steps 2 to 5 is the **runtime's** half: Docker turns this into a process with new namespaces, a cgroup with whatever `--memory` and `--pids-limit` you pass, and the image's files as its root filesystem. The same image can run with different limits and views every time it starts.

## Check it

1. In the captures, which observation shows **isolation**, and which shows **accounting and limits**?
2. A container's service is killed with `OOMKilled` while `free -h` on the host shows plenty of memory. Where do you look?
3. `docker stop` takes ten seconds every time for an image whose entrypoint is `sh run.sh`, where the script starts the Go service. Why, and what's the smallest fix?

<details>
<summary>Answers</summary>

1. Isolation: the two-process `ps` and the separate hostname and namespace IDs in step 2. Accounting and limits: `pids.current` counting the group's tasks in step 3, and the refused fork and `pids.events` in step 4.
2. At the container's cgroup, not the host: its `memory.max` and `memory.events` (`docker inspect` shows the limit it was started with). The limit is per group, so the host's free memory doesn't help.
3. `sh` is PID 1 and has no SIGTERM handler, so it ignores the signal, and the Go service (a child) never receives it. After ten seconds Docker sends SIGKILL. Make the script end with `exec /switchyard`, so the service replaces the shell as PID 1 and handles SIGTERM itself.

</details>

This proves a container's view and limits are kernel settings you can create and inspect by hand. It doesn't cover the root filesystem (`pivot_root` into the image's layers) or network namespaces. The Kubernetes shared unit uses both through a real runtime.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `unshare: unshare failed: Operation not permitted` | The host blocks unprivileged user namespaces | Use a lab VM that allows them; record the constraint |
| `ps` inside still shows the host's processes | No `--mount-proc`, so `/proc` is still the host's | Add `--mount-proc` (it implies a mount namespace) |
| `mkdir: cannot create directory ... Permission denied` under `/sys/fs/cgroup` | The subtree isn't delegated to you | Get a delegated subtree (`systemd-run --user --scope -p Delegate=yes bash`) |
| No `pids.max` file in your group | The pids controller isn't enabled for children | `+pids` must be in the parent's `cgroup.subtree_control` |
| `printf: I/O error` writing `cgroup.procs` | The process can't move between groups whose common ancestor you don't own | Start your shell inside the delegated subtree |
| `rmdir: ... Device or resource busy` | Processes are still in the group | Write `1` to its `cgroup.kill`, or wait for them to exit |
| `docker stop` always takes 10 s | PID 1 ignores SIGTERM | Handle SIGTERM in PID 1, `exec` into the service, or use `--init` |

Read more: the Linux man pages [namespaces(7)](https://man7.org/linux/man-pages/man7/namespaces.7.html) and [cgroups(7)](https://man7.org/linux/man-pages/man7/cgroups.7.html), and the kernel's [cgroup v2 documentation](https://docs.kernel.org/admin-guide/cgroup-v2.html).
