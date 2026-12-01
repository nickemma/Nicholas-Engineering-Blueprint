# Event streams · Evidence

The reference uses Go 1.26.6, the `apache/kafka:4.1.0` broker image, and the `postgres:17` database image.

- [Gate capture](gate.txt). Forced rollback, two crash windows, offset resume, a fresh-group rebuild, and the duplicate-count negative control.
- [Clean lesson replay](replay.txt). Every lesson marker from a fresh scratch directory with the live gate enabled.

## Lesson captures

[lessons/](lessons/) holds the runs the lessons quote, captured on 2026-12-01 with Go 1.26.6, `postgres:17` and `apache/kafka:4.1.0`, Kafka published on `127.0.0.1:9092` as lesson 03 shows. The command grows in three stages (lessons 02, 03 and 04); each part of the walkthrough used that lesson's stage, and the final stage is byte-identical to the code the gate checks.

- `walkthrough.txt`: lessons 02–05 in one lab. It covers the forced rollback, the dual-write "Break it" (the event lost even on retry), the relay crash and its duplicate at the next offset, the projector crash and its reread, the no-dedup "Break it" (`job-a: 3`), the rebuild, the retention settings, and the 40-second wait of a caught-up group.
- `l01-test.txt` and `l01-break.txt`: the event tests, and the same tests with the key check removed.
- `exercise-2.txt`: a projector transaction refused by a check constraint, leaving no inbox row and no committed offset, then retried.

The extension and warehouse sample sessions on the exercises page came from private reference solutions, which aren't published.

Findings while building the lessons:

- **The projector read partition 0 first,** though `event-1` (partition 1) was published first. Order holds only within a partition.
- **`seq` jumped from 1 to 4,** because rolled-back outbox inserts still use identity values.
- **An outbox insert on another connection fails** with a foreign-key violation, because that connection can't see the uncommitted history row (checked for lesson 02's first question).
- **A `cancel` reusing a recorded event's ID was silently accepted** by a first version of the extension's reference, because the writer's repeat check compared only the job. The extension's spec now requires it to be refused.

