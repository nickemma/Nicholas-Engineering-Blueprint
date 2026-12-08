# Integrity and encryption · Exercises

This page has three exercises, and none has solution code. They work on the engine and the audit feed you built, so use a branch, temporary keys and throwaway logs:

~~~bash
git switch -c extend/integrity
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes. Compare your results with the [gate results](evidence/README.md).

## Exercise 1: keep key rotation safe for older readers (about 3 hours)

1. **What you're doing:** finding out when an old encryption key can really be thrown away. Rotation makes new writes use a new key, but old versions, pinned readers and values nobody has rewritten still need the old one.
2. **The finished result:** a Rust test in the storage crate that:
   - writes `audit` and `job` with key 1 active, pins a snapshot, rotates to key 2 and overwrites `job`, then flushes and compacts **while the pin is held**;
   - records which key ID the latest read of `job` and the pinned read need, from the envelope's key ID;
   - reads both through a keyring holding **only** key 2, and stores a copy of the latest `job` with one byte changed, to compare the two failures;
   - drops the pin, compacts again, and reads `job` and `audit` through the key-2-only keyring;
   - lists the key IDs that live values still use.
3. **A sample session,** the reference test's output:

   ~~~text
   pinned, after compaction: latest job needs key 2, pinned job needs key 1
   keyring with only key 2: latest job "revision 2"
   keyring with only key 2: pinned job error: value key ID unavailable
   keyring with only key 2: a changed byte error: value authentication failed
   pin released, compacted again: job "revision 2"; audit error: value key ID unavailable
   key IDs still in use by live values: [1, 2]
   ~~~
4. **Done when:**
   1. Your test asserts each of those outcomes, by its error, not by its wording alone.
   2. Your note explains how "key ID unavailable" differs from "authentication failed": which one is a configuration problem you fix by supplying a key, and which one means the bytes can't be trusted.
   3. It explains why rewriting `job` proved nothing about key 1, and what a safe retirement check has to look at: every live value, every version a pinned reader can still see, and anything not yet compacted.
5. **Stretch goal:** a re-encryption pass that rewrites every value still sealed with key 1, and a check that reports when key 1 has no readers left.
6. **Hints:** lesson 01 (tenant scope) and lesson 02 (the envelope's layout, with the key ID in bytes 1 to 4, the keyring file, and why the physical key is in the associated data). The previous module's lesson 05 is the pinned snapshot, and its lesson 06 the compaction that keeps what a pin can see.

## Exercise 2: compare event identity with stream position (about 3 hours)

1. **What you're doing:** separating two kinds of duplicate in the audit log. The same Kafka record delivered twice is one kind; the same logical event published twice is another. Both end up as more than one audit record, and the commitments must cover each.
2. **The finished result:** a session and a note. On a single-node Kafka from the [event streams](../../shared-units/event-streams/README.md) unit, create a one-partition topic and publish `event-1` twice and then `event-2`, all for `job-7`. Run the feed built with the gate's `integritygate` tag, stopped with `AUDIT_GATE_STOP=before-commit` after its first durable append. Restart it, then sign a checkpoint and prove each record's inclusion.
3. **A sample session,** from the reference run. `feed` runs `auditfeed -brokers 127.0.0.1:9092 -topic job-history -group audit -writer audit-writer -log audit.log`, and `offsets` shows the group's partition, committed offset, log-end offset and lag:

   ~~~text
   $ AUDIT_GATE_STOP=before-commit feed -count 1; echo "exit status: $?"
   stopped before-commit
   exit status: 73
   $ audit-writer dump audit.log
   {"id":"event-1","job":"job-7","kind":"job-recorded","version":1,"topic":"job-history","partition":0,"offset":0}
   $ offsets
   PARTITION CURRENT-OFFSET LOG-END-OFFSET LAG
   0 - 3 -
   $ feed -count 3; echo "exit status: $?"
   exit status: 0
   $ audit-writer dump audit.log
   {"id":"event-1","job":"job-7","kind":"job-recorded","version":1,"topic":"job-history","partition":0,"offset":0}
   {"id":"event-1","job":"job-7","kind":"job-recorded","version":1,"topic":"job-history","partition":0,"offset":0}
   {"id":"event-1","job":"job-7","kind":"job-recorded","version":1,"topic":"job-history","partition":0,"offset":1}
   {"id":"event-2","job":"job-7","kind":"job-recorded","version":1,"topic":"job-history","partition":0,"offset":2}
   $ offsets
   PARTITION CURRENT-OFFSET LOG-END-OFFSET LAG
   0 3 3 0
   $ auditctl keygen writer && auditctl keygen witness
   $ auditctl checkpoint audit.log job-history writer.key > cp4.json
   $ for i in 0 1 2 3; do auditctl include audit.log job-history cp4.json writer.pub $i; done
   inclusion verified
   inclusion verified
   inclusion verified
   inclusion verified
   ~~~

   The first two records are one Kafka record, offset 0, appended before the stop and again after the restart, because no offset had been committed. The second and third are one logical event, `event-1`, at two offsets. The signed checkpoint covers all four.
4. **Done when:**
   1. Your note lists the durable records with their event IDs and positions, and names each duplicate's kind and cause.
   2. It says how a reader of the audit log would collapse each kind: by topic, partition and offset for redelivery, and by event ID for republishing. Which one could the feed have prevented, and how?
   3. It explains why the checkpoint must cover the replayed record rather than skip it.
5. **Stretch goal:** make the feed skip a record whose topic, partition and offset are already the last one in the audit log, and show the redelivery gone and the republished event still there.
6. **Hints:** lesson 03 (append before committing the offset, the stop points, and why a stop before commit replays) and lesson 04 (signing a checkpoint and checking inclusion). Kafka's console producer takes a key with `--property parse.key=true --property key.separator='|'`, and `kafka-consumer-groups.sh --describe --group audit` shows the committed offset.

## Exercise 3: reopen a witness between valid checkpoints (about 2 hours)

1. **What you're doing:** checking that the witness remembers what it accepted, across restarts, and refuses a head that's validly signed but goes backwards.
2. **The finished result:** a session, and an `auditctl verify RECEIPT ORIGIN SIGNER_PUB WITNESS_PUB` command you add, which checks both signatures on a receipt with two different public keys. Each `auditctl` run is a new process that reads the witness's state file, so every call is a restart. Append one record, sign a checkpoint and get a receipt; append another, sign again and get a second receipt; then offer the first checkpoint again.
3. **A sample session,** from the reference run, with fresh `writer` and `witness` keys:

   ~~~text
   $ printf '%s' '{"id":"event-1","job":"job-7","kind":"job-recorded","version":1,"topic":"job-history","partition":0,"offset":0}' | audit-writer append audit.log
   ok
   $ auditctl checkpoint audit.log job-history writer.key > cp1.json
   $ auditctl witness audit.log job-history cp1.json writer.pub witness-state.json witness.key > receipt1.json
   $ printf '%s' '{"id":"event-2","job":"job-7","kind":"job-recorded","version":1,"topic":"job-history","partition":0,"offset":2}' | audit-writer append audit.log
   ok
   $ auditctl checkpoint audit.log job-history writer.key > cp2.json
   $ auditctl witness audit.log job-history cp2.json writer.pub witness-state.json witness.key > receipt2.json; echo "exit status: $?"
   exit status: 0
   $ auditctl verify receipt2.json job-history writer.pub witness.pub
   receipt verified: size 2, signed by the log and by the witness
   $ auditctl verify receipt2.json job-history witness.pub witness.pub; echo "exit status: $?"
   invalid audit checkpoint signature or identity
   exit status: 1
   $ auditctl include audit.log job-history cp1.json writer.pub 0
   inclusion verified
   $ auditctl witness audit.log job-history cp1.json writer.pub witness-state.json witness.key; echo "exit status: $?"
   checkpoint rollback
   exit status: 1
   $ cmp witness-state.json accepted-state.json && echo "the refusal left the witness state as it was"
   the refusal left the witness state as it was
   ~~~

   `accepted-state.json` is a copy of the state file taken just after the second receipt. The first checkpoint's signature is still valid, as `include` shows, and the witness refuses it anyway: it has already accepted a larger tree.
4. **Done when:**
   1. Your `verify` passes with the right two keys and fails with either one swapped, and has a test.
   2. The rollback is refused and the witness state is byte-for-byte unchanged.
   3. Your note explains how an independent reader uses its last trusted receipt when the writer hands it an older checkpoint, and what it can and can't conclude if the writer and the witness disagree.
5. **Stretch goal:** offer a checkpoint of the same size with a **different** root, signed by the real writer key, as lesson 05's fixtures do, from the command line, and show the witness's answer.
6. **Hints:** lesson 04 (checkpoints, signatures and inclusion proofs) and lesson 05 (the witness, its state file, consistency proofs and `Receipt.Verify`). The audit writer rejects input with a trailing newline, so use `printf '%s'`, not `echo` or `<<<`.
