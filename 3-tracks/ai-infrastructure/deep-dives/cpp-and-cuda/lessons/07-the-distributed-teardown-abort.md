# 07 The distributed teardown abort

## The problem

On 10 December 2026 the Blueprint's own CI failed in AI 02 lesson 10. `serve.ddpnet`, the two-rank data-parallel trainer, had printed its result, matching the serial reference, and then one rank died on the way out:

~~~text
terminate called without an active exception
E1210 18:12:53.467000 123571 .venv/lib/python3.12/site-packages/torch/distributed/elastic/multiprocessing/api.py:1002] failed (exitcode: -6) local_rank: 1 (pid: 123647) of binary: /tmp/guide-m3be_gwx/serve/.venv/bin/python
...
serve.ddpnet FAILED
------------------------------------------------------------
Root Cause (first observed failure):
[0]:
  time      : 2026-12-10_18:12:53
  rank      : 1 (local_rank: 1)
  exitcode  : -6 (pid: 123647)  (SIGABRT)
  error_file: <N/A>
  traceback : Signal 6 (SIGABRT) received by PID 123647
============================================================
~~~

Exit code -6 is SIGABRT. `terminate called without an active exception` is the message from lesson 03: C++ called `std::terminate` with no exception in flight. The rerun passed. Run in a loop on a laptop, the same job aborted twice in 270 runs.

A crash that happens one time in a hundred, after the work is done, is easy to wave away as a flake. Retrying doesn't fix it. It's in your pipeline, and on a cluster with thousands of ranks, one in a hundred happens every job. This lesson finds out what it was, makes it happen every time, and fixes it.

## The mental model

- A **process group** is the set of ranks a collective like `all_reduce` runs across. With the Gloo backend on CPUs, each group runs its own native threads: one `gloo_tcp_loop` that moves bytes, and two `pt_gloo_runloop` workers that run the collectives your Python code queues.
- A collective's **work** object holds references to its tensors. A worker keeps the work object, and with it the tensors, until the end of its loop iteration, a little after your `all_reduce` call has returned.
- Lesson 05 showed that a tensor with a Python object attached shares ownership with it. When the last C++ reference goes, `intrusive_ptr` calls `decref_pyobject`. If Python has let go too, that frees the Python object right there, **on whichever thread dropped the reference**. Freeing a Python object needs the **GIL**, Python's lock.
- A thread that waits for the GIL while the interpreter is **finalizing** (shutting down) doesn't get it. Python 3.12 ends that thread on the spot with `pthread_exit`. In C++, `pthread_exit` unwinds the stack like an exception, and unwinding into a `noexcept` function calls `std::terminate`.
- `destroy_process_group()` doesn't stop a group's threads. They stop when the group's C++ object is destroyed, which happens when its last reference goes, and DDP keeps references to the default group.

## The pattern

When a process aborts after its work is done, list the threads still running at exit and ask who owns them. A race you can't catch, you can force: in gdb, `set scheduler-locking on` lets you run one thread at a time, in the order you choose.

## Build it

### Step 1. Who owns the threads

Create `py/threads.py`. It lists the process's native threads, by the names Linux keeps for them, before and after `destroy_process_group()`. With `--ddp`, it wraps a model in DDP first, as `ddpnet` does:

<!-- file: py/threads.py -->
~~~python
# Lists this process's native threads before and after
# destroy_process_group(). With --ddp, a DDP model uses the group first.
import os
import sys
import time

import torch
import torch.distributed as dist
from torch.nn.parallel import DistributedDataParallel as DDP


def threads():
    # Linux names every thread in /proc/self/task/<id>/comm. It may still list
    # one that ended a moment ago, so give it time to tidy up.
    time.sleep(0.2)
    names = (open(f"/proc/self/task/{t}/comm").read().strip() for t in os.listdir("/proc/self/task"))
    return sorted(n for n in names if n != "python")


dist.init_process_group("gloo")
if "--ddp" in sys.argv[1:]:
    model = DDP(torch.nn.Linear(64, 1))
print("before destroy:", threads())
dist.destroy_process_group()
print("after destroy: ", threads())
~~~

`torch.distributed.run`, which you may know as `torchrun`, starts the ranks and gives each one its rank and the address to meet at. One rank is enough to see the threads:

<!-- run: .venv/bin/python -m torch.distributed.run --standalone --nproc-per-node=1 py/threads.py > threads.txt 2>&1 && grep -qx 'after destroy:  \[\]' threads.txt || { cat threads.txt; false; } -->

~~~bash
./tools/lab .venv/bin/python -m torch.distributed.run --standalone --nproc-per-node=1 py/threads.py 2>/dev/null
./tools/lab .venv/bin/python -m torch.distributed.run --standalone --nproc-per-node=1 py/threads.py --ddp 2>/dev/null
~~~

~~~text
$ ./tools/lab .venv/bin/python -m torch.distributed.run --standalone --nproc-per-node=1 py/threads.py 2>/dev/null
before destroy: ['gloo_tcp_loop', 'pt_gloo_runloop', 'pt_gloo_runloop']
after destroy:  []
$ ./tools/lab .venv/bin/python -m torch.distributed.run --standalone --nproc-per-node=1 py/threads.py --ddp 2>/dev/null
before destroy: ['gloo_tcp_loop', 'pt_gloo_runloop', 'pt_gloo_runloop']
after destroy:  ['gloo_tcp_loop', 'pt_gloo_runloop', 'pt_gloo_runloop']
~~~

Without DDP, destroying the group stopped its three threads. With DDP, they were still running after `destroy_process_group()` returned: the DDP model still holds the group, so the C++ object lives on, and its threads with it. In `ddpnet`, they ran until Python shut down.

### Step 2. Read the worker

Fetch Gloo's process group from the commit your wheel was built from, and read the worker's loop and the group's destructor:

~~~bash
V=$(./tools/lab .venv/bin/python -c "import torch; print(torch.version.git_version)")
curl -sfL -o third_party/pytorch/ProcessGroupGloo.cpp https://raw.githubusercontent.com/pytorch/pytorch/$V/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp
sed -n '726,753p' third_party/pytorch/ProcessGroupGloo.cpp
sed -n '632,648p' third_party/pytorch/ProcessGroupGloo.cpp
~~~

~~~text
$ V=$(./tools/lab .venv/bin/python -c "import torch; print(torch.version.git_version)")
$ curl -sfL -o third_party/pytorch/ProcessGroupGloo.cpp https://raw.githubusercontent.com/pytorch/pytorch/$V/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp
$ sed -n '726,753p' third_party/pytorch/ProcessGroupGloo.cpp
  while (!stop_) {
    if (workQueue_.empty()) {
      workProduceCV_.wait(lock);
      continue;
    }

    auto work = std::move(workQueue_.front());
    workQueue_.pop_front();
    workInProgress_[workerIndex] = work;
    lock.unlock();

    // Notify after releasing the lock so that the waiter
    // does not immediately block.
    workConsumeCV_.notify_one();

    AsyncWork::execute(work);
    // TODO: Need to find a way to calculate the difference of duration of two
    // c10d::Event
    pgStatus_->lastCompletedSeq = static_cast<int64_t>(work->seq_);
    pgStatus_->lastCompletedWorkName = opTypeToString(work->opType_);
    // TODO: We need to have numel of tensors for gloo as well.
    pgStatus_->lastCompletedNumelIn = 0;
    pgStatus_->lastCompletedNumelOut = 0;
    FlightRecorder<c10::Event>::get()->retire_id(
        work->trace_id_, work->trace_reset_epoch_, false);
    lock.lock();
    workInProgress_[workerIndex].reset();
  }
$ sed -n '632,648p' third_party/pytorch/ProcessGroupGloo.cpp
ProcessGroupGloo::~ProcessGroupGloo() {
  std::unique_lock<std::mutex> lock(workMutex_);
  workConsumeCV_.wait(lock, [&] { return workQueue_.empty(); });

  // Queue is empty, signal stop
  stop_ = true;

  // Release lock to allow threads to terminate
  lock.unlock();

  workProduceCV_.notify_all();

  // Wait for worker threads to terminate
  for (auto& thread : threads_) {
    thread.join();
  }
}
~~~

- `auto work` is a local `intrusive_ptr`. `AsyncWork::execute(work)` runs the collective and marks it complete, and that's what your `all_reduce` call was waiting for. Your Python code carries on from there. Meanwhile the worker records some status, calls `retire_id`, and only drops `work`, and with it the tensor, when the iteration ends at the `}`.
- If your Python code dropped the tensor in that gap, the worker holds the last reference, and the worker frees the Python object.
- The destructor sets `stop_`, wakes the workers, and **joins** them: each one finishes its iteration and returns. Once the group is destroyed, none of its threads can be holding anything.

### Step 3. Find the noexcept

The worker drops the reference through `intrusive_ptr`. Read the line that hands it to Python, then the declaration of the function it calls:

~~~bash
I=.venv/lib/python3.12/site-packages/torch/include/c10
sed -n '434,441p' $I/util/intrusive_ptr.h
grep -n 'decref_pyobject() const noexcept' $I/core/TensorImpl.h
~~~

~~~text
$ I=.venv/lib/python3.12/site-packages/torch/include/c10
$ sed -n '434,441p' $I/util/intrusive_ptr.h
    } else if constexpr (detail::TargetTraits<TTarget>::can_have_pyobject) {
      // If the refcount transitioned from 2 to 1, we need to decref the
      // PyObject. In other words, we don't want to keep the PyObject alive if
      // there are no C++ references to this object other than the PyObject
      // itself.
      if (has_pyobject && new_refcount == 1) {
        target->decref_pyobject();
      }
$ grep -n 'decref_pyobject() const noexcept' $I/core/TensorImpl.h
2215:  void decref_pyobject() const noexcept final;
~~~

When the C++ count drops to 1, the only owner left is the Python object, so C++ lets go of it with `decref_pyobject`. That function is `noexcept`. Anything that unwinds out of it, an exception or a thread exit, can't, and becomes `std::terminate`.

### Step 4. Make it happen every time

On its own, the abort needs the worker to lose a race by a few microseconds. gdb can lose it on purpose. Create `py/teardown.py`, the end of `ddpnet` on one rank, cut down to what matters. Ignore `--fix` until step 5:

<!-- file: py/teardown.py -->
~~~python
# The end of serve.ddpnet on one rank, cut down: all-reduce a tensor made in
# Python, drop it, wait, exit. With --fix, the all-reduce runs on a group of
# its own, destroyed before the wait.
import sys
import time

import torch
import torch.distributed as dist


def main():
    fix = "--fix" in sys.argv[1:]
    dist.init_process_group("gloo")
    group = dist.new_group(backend="gloo") if fix else None
    grads = torch.zeros(2113)
    dist.all_reduce(grads, group=group)
    if fix:
        dist.destroy_process_group(group)
        del group  # the last reference: the group's threads stop here
    del grads
    time.sleep(0.5)  # waits without the GIL, as a busy rank 0 would hold rank 1 up


main()
~~~

The `time.sleep` stands in for whatever else the rank does before it exits, waiting for rank 0, say. Like any blocking call, it waits without holding the GIL.

A two-rank job needs both ranks running. Create `tools/two-ranks`, which runs rank 0 normally and rank 1 under gdb:

<!-- file: tools/two-ranks -->
~~~sh
#!/bin/sh
# Runs a two-rank job in this container: rank 0 normally, in the background,
# and rank 1 under gdb with a script of gdb commands.
#   tools/two-ranks GDB_SCRIPT PYTHON_SCRIPT [ARGS...]
set -eu
commands=$1
shift
export MASTER_ADDR=127.0.0.1 MASTER_PORT=29531 WORLD_SIZE=2
RANK=0 .venv/bin/python "$@" &
RANK=1 gdb -q -batch -x "$commands" --args .venv/bin/python "$@"
wait
~~~

~~~bash
chmod +x tools/two-ranks
~~~

Then create `gdb/teardown.gdb`. It stops the worker just after the all-reduce, then runs one thread at a time: the worker until it lets go of the GIL to free the tensor, then the main thread into interpreter shutdown, then both:

<!-- file: gdb/teardown.gdb -->
~~~text
# Forces the order of events behind the CI abort, one thread at a time.
set breakpoint pending on
set print thread-events off
set pagination off
set filename-display basename
# Gloo's worker calls retire_id just after it runs a collective.
break c10d::FlightRecorder<c10::Event>::retire_id
run
printf "\n== 1. The worker has run the all-reduce. Where is the main thread?\n"
set $worker = $_thread
delete
set scheduler-locking on
thread 1
bt 3
printf "\n== 2. Run the worker alone until it lets go of the GIL mid-cleanup\n"
eval "thread %d", $worker
eval "break PyEval_RestoreThread thread %d", $worker
continue
bt 6
printf "\n== 3. Run the main thread alone into interpreter shutdown\n"
delete
thread 1
tbreak PyGC_Collect
continue
printf "\n== 4. Let both run\n"
set scheduler-locking off
continue
bt 14
~~~

- `set scheduler-locking on` makes `continue` run only the current thread. The others stay frozen.
- `$_thread` is the number of the thread that hit the breakpoint. `eval` builds a command from it, so `break … thread N` stops only that thread.
- `PyGC_Collect` is the garbage collection Python runs as it finalizes, after it has marked itself as finalizing.

~~~bash
./tools/lab tools/two-ranks gdb/teardown.gdb py/teardown.py
~~~

~~~text
$ ./tools/lab tools/two-ranks gdb/teardown.gdb py/teardown.py
Breakpoint 1 (c10d::FlightRecorder<c10::Event>::retire_id) pending.
Function "c10d::FlightRecorder<c10::Event>::retire_id" not defined.
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
[Switching to Thread 0x7fffb261a6c0 (LWP 57)]

Thread 18 "pt_gloo_runloop" hit Breakpoint 1.1, 0x00007fffe7152754 in c10d::FlightRecorder<c10::Event>::retire_id(std::optional<unsigned long>, std::optional<unsigned long>, bool) () from /home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/lib/libtorch_cpu.so

== 1. The worker has run the all-reduce. Where is the main thread?
[Switching to thread 1 (Thread 0x7ffff7c71080 (LWP 19))]
#0  0x00007ffff7d5e8df in clock_nanosleep () from /lib/x86_64-linux-gnu/libc.so.6
#0  0x00007ffff7d5e8df in clock_nanosleep () from /lib/x86_64-linux-gnu/libc.so.6
#1  0x000000000064df5a in pysleep (timeout=<optimized out>) at timemodule.c:2182
#2  time_sleep (self=<optimized out>, timeout_obj=<optimized out>) at timemodule.c:425

== 2. Run the worker alone until it lets go of the GIL mid-cleanup
[Switching to thread 18 (Thread 0x7fffb261a6c0 (LWP 57))]
#0  0x00007fffe7152754 in c10d::FlightRecorder<c10::Event>::retire_id(std::optional<unsigned long>, std::optional<unsigned long>, bool) () from /home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/lib/libtorch_cpu.so
Breakpoint 2 at 0x5fc3e0: file ceval_gil.c, line 705.

Thread 18 "pt_gloo_runloop" hit Breakpoint 2, PyEval_RestoreThread (tstate=0x7fffa4009490) at ceval_gil.c:705
warning: 705	ceval_gil.c: No such file or directory
#0  PyEval_RestoreThread (tstate=0x7fffa4009490) at ceval_gil.c:705
#1  0x00007ffff6087452 in THPVariable_clear(THPVariable*) () from /home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/lib/libtorch_python.so
#2  0x00007ffff60874d1 in THPVariable_dealloc(_object*) () from /home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/lib/libtorch_python.so
#3  0x000000000059f0c3 in subtype_dealloc (self=<Tensor at remote 0x7ffff79eab70>) at typeobject.c:2051
#4  0x00007ffff5f73868 in torch::detail::(anonymous namespace)::ConcretePyInterpreterVTable::decref(_object*) const () from /home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/lib/libtorch_python.so
#5  0x00007ffff6f44bb6 in c10::TensorImpl::decref_pyobject() const () from /home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/lib/libc10.so

== 3. Run the main thread alone into interpreter shutdown
[Switching to thread 1 (Thread 0x7ffff7c71080 (LWP 19))]
#0  0x00007ffff7d5e8df in clock_nanosleep () from /lib/x86_64-linux-gnu/libc.so.6
Temporary breakpoint 3 at 0x6bd580: file gcmodule.c, line 2095.
warning: 2095	gcmodule.c: No such file or directory

Thread 1 "python" hit Temporary breakpoint 3, PyGC_Collect () at gcmodule.c:2095

== 4. Let both run
terminate called without an active exception

Thread 18 "pt_gloo_runloop" received signal SIGABRT, Aborted.
[Switching to Thread 0x7fffb261a6c0 (LWP 57)]
0x00007ffff7d108fc in pthread_kill () from /lib/x86_64-linux-gnu/libc.so.6
#0  0x00007ffff7d108fc in pthread_kill () from /lib/x86_64-linux-gnu/libc.so.6
#1  0x00007ffff7cb727e in raise () from /lib/x86_64-linux-gnu/libc.so.6
#2  0x00007ffff7c9a8ff in abort () from /lib/x86_64-linux-gnu/libc.so.6
#3  0x00007fffe0627ff5 in ?? () from /lib/x86_64-linux-gnu/libstdc++.so.6
#4  0x00007fffe063d0da in ?? () from /lib/x86_64-linux-gnu/libstdc++.so.6
#5  0x00007fffe0627a55 in std::terminate() () from /lib/x86_64-linux-gnu/libstdc++.so.6
#6  0x00007fffe062792a in ?? () from /lib/x86_64-linux-gnu/libstdc++.so.6
#7  0x00007ffff74b2ce5 in ?? () from /lib/x86_64-linux-gnu/libgcc_s.so.1
#8  0x00007ffff74b33c0 in _Unwind_ForcedUnwind () from /lib/x86_64-linux-gnu/libgcc_s.so.1
#9  0x00007ffff7d17574 in ?? () from /lib/x86_64-linux-gnu/libc.so.6
#10 0x00007ffff7d0faf2 in pthread_exit () from /lib/x86_64-linux-gnu/libc.so.6
#11 0x00000000004bb519 in PyThread_exit_thread () at thread_pthread.h:370
#12 0x00000000004a5059 in take_gil (tstate=tstate@entry=0x7fffa4009490) at ceval_gil.c:353
#13 0x00000000005fc3fe in PyEval_RestoreThread (tstate=0x7fffa4009490) at ceval_gil.c:708
~~~

- **1.** The worker has finished the all-reduce. The main thread is already in `time.sleep`: it ran `del grads` first, so the worker holds the last reference.
- **2.** The worker is in `decref_pyobject` (#5, the `noexcept` function from step 3), freeing the Python tensor. `THPVariable_clear` let go of the GIL partway through, and now wants it back: `PyEval_RestoreThread`.
- **3.** The GIL is free, so the main thread finishes its sleep, returns from `main()`, and starts finalizing.
- **4.** The worker asks for the GIL. `take_gil` sees that Python is finalizing and calls `PyThread_exit_thread`, which calls `pthread_exit`. glibc ends a thread by unwinding it, `_Unwind_ForcedUnwind`, so destructors run. The unwind reaches `decref_pyobject`, which is `noexcept`, and `std::terminate` aborts the process with CI's message.

The real run had the same race. Most of the time, the worker dropped its reference before the main thread got around to finalizing. One time in a hundred or so, it didn't.

The CPython documentation records the change: since Python 3.13.8, a thread that asks for the GIL during finalization hangs, instead of exiting. On those versions this bug can't abort, but the thread still never finishes what it was doing. The fix is the same: don't leave the thread running.

### Step 5. Fix it

Only one collective in `ddpnet` used a tensor that Python owns: the timing all-reduce, which DDP doesn't drive. With `--fix`, `teardown.py` runs it on a **group of its own**, made with `dist.new_group`, and destroys that group as soon as the all-reduce is done. `del group` drops the last reference, so the destructor from step 2 runs, and joins the workers. They finish while Python is nowhere near shutting down.

The forced order from step 4 can't happen now, because the worker it waits for is gone. So check that instead. Create `gdb/teardown-check.gdb`, which stops the main thread at `time.sleep` and lists the Gloo threads still running. gdb's `|` pipes a command's output through a shell command:

<!-- file: gdb/teardown-check.gdb -->
~~~text
# Stops rank 1 when its main thread reaches time.sleep (time_sleep in C) and
# lists the Gloo threads still running in it.
set breakpoint pending on
set print thread-events off
set pagination off
break time_sleep
run
printf "\n== The main thread reached time.sleep. Gloo threads still running:\n"
| info threads | grep gloo
~~~

<!-- run: .venv/bin/python -m torch.distributed.run --standalone --nproc-per-node=2 py/teardown.py --fix -->

~~~bash
./tools/lab tools/two-ranks gdb/teardown-check.gdb py/teardown.py --fix
~~~

~~~text
$ ./tools/lab tools/two-ranks gdb/teardown-check.gdb py/teardown.py --fix
Breakpoint 1 at 0x64dee0: file ../Modules/timemodule.c, line 416.
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
warning: 416	../Modules/timemodule.c: No such file or directory

Thread 1 "python" hit Breakpoint 1, time_sleep (self=<module at remote 0x7ffff7bda430>, timeout_obj=<float at remote 0x7ffff7b2b410>) at ../Modules/timemodule.c:416

== The main thread reached time.sleep. Gloo threads still running:
  17   Thread 0x7fffb2e1b6c0 (LWP 53) "gloo_tcp_loop"   0x00007ffff7d9bf12 in epoll_wait () from /lib/x86_64-linux-gnu/libc.so.6
  18   Thread 0x7fffb261a6c0 (LWP 57) "pt_gloo_runloop" 0x00007ffff7d0ab41 in ?? () from /lib/x86_64-linux-gnu/libc.so.6
  19   Thread 0x7fffb1e196c0 (LWP 58) "pt_gloo_runloop" 0x00007ffff7d0ab41 in ?? () from /lib/x86_64-linux-gnu/libc.so.6
~~~

Three threads: the default group's. In `ddpnet`, DDP holds that group until exit, but its collectives run on gradient buckets that DDP's reducer keeps alive itself, so a worker never holds the last reference to one. The timing group's three are gone before the main thread gets to the sleep.

AI 02 lesson 10's `ddpnet` makes the same change: its timing all-reduce runs on a group called `timing`, followed by `dist.destroy_process_group(timing)` and `del timing`. The unpatched script aborted 1 time in 30, then 1 in 120, in loops on a laptop. The patched one ran 300 times without one.

## Break it

`destroy_process_group` sounds like it would destroy the group. Take out the `del`. In `py/teardown.py`:

<!-- edit: py/teardown.py -->
~~~python
        dist.destroy_process_group(group)
        del group  # the last reference: the group's threads stop here
~~~
~~~python
        dist.destroy_process_group(group)
~~~

~~~bash
./tools/lab tools/two-ranks gdb/teardown-check.gdb py/teardown.py --fix 2>&1 | grep -A9 '^=='
~~~

~~~text
$ ./tools/lab tools/two-ranks gdb/teardown-check.gdb py/teardown.py --fix 2>&1 | grep -A9 '^=='
== The main thread reached time.sleep. Gloo threads still running:
  17   Thread 0x7fffb2e1b6c0 (LWP 53) "gloo_tcp_loop"   0x00007ffff7d9bf12 in epoll_wait () from /lib/x86_64-linux-gnu/libc.so.6
  18   Thread 0x7fffb261a6c0 (LWP 56) "pt_gloo_runloop" 0x00007ffff7d0ab41 in ?? () from /lib/x86_64-linux-gnu/libc.so.6
  19   Thread 0x7fffb1e196c0 (LWP 58) "pt_gloo_runloop" 0x00007ffff7d0ab41 in ?? () from /lib/x86_64-linux-gnu/libc.so.6
  20   Thread 0x7fffb16186c0 (LWP 60) "gloo_tcp_loop"   0x00007ffff7d9bf12 in epoll_wait () from /lib/x86_64-linux-gnu/libc.so.6
  21   Thread 0x7fffb0e176c0 (LWP 62) "pt_gloo_runloop" 0x00007ffff7d0ab41 in ?? () from /lib/x86_64-linux-gnu/libc.so.6
  22   Thread 0x7fffabfff6c0 (LWP 64) "pt_gloo_runloop" 0x00007ffff7d0ab41 in ?? () from /lib/x86_64-linux-gnu/libc.so.6
~~~

Six threads. `destroy_process_group(group)` removed the group from PyTorch's tables, but the local variable `group` still refers to it, so the C++ object, and its threads, live on until `main` returns. That's after the sleep, and in `ddpnet`, after everything else too. Destroying a resource and freeing the object behind it are two different events, and only the second stops the threads. Put the line back:

<!-- edit: py/teardown.py -->
~~~python
        dist.destroy_process_group(group)
~~~
~~~python
        dist.destroy_process_group(group)
        del group  # the last reference: the group's threads stop here
~~~

## Check it

`tools/two-ranks gdb/teardown.gdb py/teardown.py` aborts every time, with the backtrace from step 4, and `gdb/teardown-check.gdb` lists three Gloo threads with `--fix`.

**Explain it:** Which threads does a Gloo process group run, and when do they stop? Why did `destroy_process_group()` leave them running in `ddpnet`? Why can a worker hold a tensor after `all_reduce` has returned? On which thread is a Python tensor freed, and why does that thread need the GIL? What does Python 3.12 do to a thread that wants the GIL during finalization, and what changed in 3.13.8? Why did a thread exit become `std::terminate`? What does `set scheduler-locking on` let you do? Why does a group of its own fix the abort, and why is `del` part of the fix?

**Read.** The CPython documentation for [`PyEval_RestoreThread`](https://docs.python.org/3/c-api/init.html#c.PyEval_RestoreThread), with its note on finalization. The gdb manual on [*All-Stop Mode*](https://sourceware.org/gdb/current/onlinedocs/gdb.html/All_002dStop-Mode.html), which covers `scheduler-locking`. PyTorch's [*Distributed communication package*](https://docs.pytorch.org/docs/stable/distributed.html), for `new_group` and `destroy_process_group`.
