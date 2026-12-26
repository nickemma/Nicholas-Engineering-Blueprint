# A Rust storage engine · Self-check

Draw the state transitions and write down your answers before running the tests.

1. How does an empty value differ from a tombstone in memory, in a WAL frame, and in the CLI output?
2. A write is synced to the WAL and the process stops before replying. What happens on reopen? What can the caller infer from its missing acknowledgment?
3. A complete frame fails its checksum. How does recovery handle it? How does that differ from a final frame cut short during append?
4. List the files and syncs involved in flushing a memtable. Which generation does open choose if the process stops just before manifest publication? What changes if it stops just after?
5. One key has enough versions to span two blocks. Where does the index seek, and when can the reader stop looking?
6. Why do SSTable filters include tombstone keys? Why can a false-positive table check incur zero data-block probes?
7. Write the rows returned by a scan at sequences before and after a delete, followed by a reinsert. Include the exclusive upper bound.
8. What versions must a full merge keep for the oldest pin? What keeps a tombstone necessary when compaction only merges some runs?
9. A full merge produces zero live runs. Where does reopen find the next sequence? How does it know which WAL to read?
10. What do the block-probe and compaction-byte counters measure? Which elapsed-time or device-I/O claims would require a different experiment?

Check your answers against the [lessons](README.md) and the [recorded gate results](evidence/README.md).

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Until now, most reads looked for keys that don't exist, and your Bloom filters were a triumph. A new feature reads ranges of a thousand keys. What do the filters do for it?

<details>
<summary>One good answer</summary>

Nothing. A filter answers "is this *one* key certainly not here?" For a range, it would have to be asked about every possible key. In the [evidence](evidence/README.md), it saved 950 of 960 block reads, for keys that weren't there.

A range has to look into every run that overlaps with it, and merge them. So now the number of runs counts: compact more, and pay with more writing. Blocks read in order help too, so larger blocks may be worth a test. Measure the new mix before you change anything, since the old reads are still there, and they still need the filters. [lesson 04](lessons/04-measure-bloom-filter-lookups.md) and [lesson 05](lessons/05-read-a-pinned-snapshot.md)

</details>

**2.** A report opens a snapshot and reads from it for six hours, while a million keys are overwritten again and again. What happens to your disk?

<details>
<summary>One good answer</summary>

It fills up. The snapshot must keep seeing the old versions, so compaction may not drop them. In the [evidence](evidence/README.md), seven versions stayed while they were pinned, and two when the pins were gone. Here it's one more old version for every key that existed when the report began, and all of them stay for six hours.

You can limit the age of a snapshot, and tell the report to start again if it's over. You can copy what the report needs, and let it read there. Or you accept it, and plan the space. What you shouldn't do is let compaction ignore an old pin. The report would go on, with a mix of old and new. [lesson 06](lessons/06-compact-with-pinned-readers.md)

</details>
