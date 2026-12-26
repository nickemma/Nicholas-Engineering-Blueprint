# 02 Decide who leads

> Stream processor capstone · Time: ~10 h · Builds on: 01, [Storage 02](../../02-consensus-in-depth/README.md)

## The problem

The leader of a partition dies. Its records are on two other disks, and nobody serves them. Somebody has to take over, and three questions come with that:

- **Who decides?** If each broker decides for itself, two may take over at the same time.
- **Who may take over?** A copy that was slow doesn't have everything that was promised.
- **What about the old leader?** It comes back an hour later, believes that it still leads, and has records that nobody else knows.

## The mental model

~~~text
 epoch 1, led by broker 1        0 ada   1 ben   2 cat ✗ (nobody else has it)
                                                  │ broker 1 dies
 epoch 2, led by broker 2        0 ada   1 ben   2 dan   3 …
                                               ▲
                                 here the two pasts part: epoch 1 ended at 2
~~~

| Term | Meaning here |
|---|---|
| **Controller** | Decides who leads and which copies are in sync. It's a state machine in your Raft group |
| **Beat** | "I'm broker 2, I'm alive, and this is my address" |
| **Version** | A number for each list of copies in sync. Whoever wants to change the list must have seen the current one |
| **Cut** | A follower takes back the part of its log that the leader doesn't have |

There are two kinds of agreement in this system, and they aren't alike. The *data* goes through the leader of its partition and its list: gigabytes, and thousands of batches a second. The question *who is on the list* goes through Raft: a few hundred bytes, now and then. Raft is the anchor, and the logs hang on it.

## The pattern

**Decide inside the state machine.** Your leases already work this way: each entry carries the time of the Raft leader, and every peer that applies it comes to the same result. The controller does the same. "Broker 1 has been quiet for 1.5 seconds, so broker 2 leads now, in epoch 2" is no message from anyone. It's what follows when the next beat is applied. There's no controller process that could die in the middle of a decision.

**Compare epochs, and not lengths.** When a follower has as many records as its leader, that says nothing. They could be others. But if each batch says in which epoch it was written, one question is enough: "my log ends in epoch 1. Where did epoch 1 end in yours?"

## Build it

### Step 1: The controller

<!-- file: internal/streams/state.go -->
~~~go
// Package streams decides which broker leads which partition. It's a state
// machine: every peer applies the same requests, and gets the same answer.
package streams

import (
	"fmt"
	"slices"
)

const (
	// Copies is how many brokers there are. Each of them has every partition.
	Copies = 3
	// Session is how long a broker may be quiet, in milliseconds.
	Session = 1500

	maxPartitions = 64
)

type Broker struct {
	Address string `json:"address"`
	Alive   bool   `json:"alive"`
	Heard   int64  `json:"heard"` // by the time in the log entries
	Boot    uint64 `json:"boot"`  // another number after each start
}

type Partition struct {
	Leader int    `json:"leader"` // 0 if there's none
	Epoch  uint64 `json:"epoch"`  // goes up with every new leader
	// Version goes up with every change of InSync. Whoever wants to change it
	// must have seen the current one.
	Version uint64 `json:"version"`
	InSync  []int  `json:"in_sync"`
}

type State struct {
	Now        int64          `json:"now"`
	Brokers    map[int]Broker `json:"brokers"`
	Partitions []Partition    `json:"partitions"`
}

type Request struct {
	Kind   string `json:"kind"` // beat, in_sync or look
	Broker int    `json:"broker"`
	// For beat.
	Address    string `json:"address,omitempty"`
	Boot       uint64 `json:"boot,omitempty"`
	Partitions int    `json:"partitions,omitempty"`
	// For in_sync, from the leader.
	Partition int    `json:"partition,omitempty"`
	Epoch     uint64 `json:"epoch,omitempty"`
	Version   uint64 `json:"version,omitempty"`
	InSync    []int  `json:"in_sync,omitempty"`
}

func New() *State { return &State{Brokers: map[int]Broker{}} }

// Apply carries out one request at the time that its log entry carries.
func (s *State) Apply(at int64, r Request) error {
	s.Now = max(s.Now, at) // A new Raft leader's clock can be behind.
	var err error
	switch {
	case r.Kind == "look":
	case r.Broker < 1 || r.Broker > Copies:
		err = fmt.Errorf("no broker %d", r.Broker)
	case r.Kind == "beat":
		s.greet(r)
		if len(s.Partitions) == 0 && len(s.Brokers) == Copies {
			s.create(min(max(r.Partitions, 1), maxPartitions))
		}
	case r.Kind == "in_sync":
		err = s.change(r)
	default:
		err = fmt.Errorf("unknown request %q", r.Kind)
	}
	s.expire()
	return err
}

// greet notes that a broker is alive. If it was started again since we last
// heard from it, it may have lost what it hadn't synced, even if that took only
// a moment. So whatever it leads gets a new epoch, and its followers compare
// their logs with its own again.
func (s *State) greet(r Request) {
	old, known := s.Brokers[r.Broker]
	s.Brokers[r.Broker] = Broker{Address: r.Address, Alive: true, Heard: s.Now, Boot: r.Boot}
	if !known || old.Boot == r.Boot {
		return
	}
	for n := range s.Partitions {
		if p := &s.Partitions[n]; p.Leader == r.Broker {
			p.Epoch++
		}
	}
}

// create gives every partition a leader, in turn, when all brokers are there.
func (s *State) create(count int) {
	for n := range count {
		s.Partitions = append(s.Partitions, Partition{
			Leader: n%Copies + 1, Epoch: 1, Version: 1, InSync: []int{1, 2, 3},
		})
	}
}

// change lets a leader take a copy off the list, or put one on it.
func (s *State) change(r Request) error {
	if r.Partition < 0 || r.Partition >= len(s.Partitions) {
		return fmt.Errorf("no partition %d", r.Partition)
	}
	p := &s.Partitions[r.Partition]
	switch {
	case p.Leader != r.Broker || p.Epoch != r.Epoch:
		return fmt.Errorf("broker %d doesn't lead partition %d in epoch %d", r.Broker, r.Partition, r.Epoch)
	case p.Version != r.Version:
		return fmt.Errorf("the list has changed since version %d", r.Version)
	case !slices.Contains(r.InSync, r.Broker):
		return fmt.Errorf("a leader is always in sync with itself")
	}
	list := slices.Clone(r.InSync)
	slices.Sort(list)
	list = slices.Compact(list)
	if list[0] < 1 || list[len(list)-1] > Copies {
		return fmt.Errorf("no such copies: %v", list)
	}
	p.InSync = list
	p.Version++
	return nil
}

// expire finds the brokers that have been quiet for too long, and replaces
// them wherever they lead. Only a copy that's in sync may take over: the others
// may not have everything that was promised.
func (s *State) expire() {
	for id, b := range s.Brokers {
		b.Alive = s.Now-b.Heard <= Session
		s.Brokers[id] = b
	}
	for n := range s.Partitions {
		p := &s.Partitions[n]
		var alive []int
		for _, id := range p.InSync {
			if s.Brokers[id].Alive {
				alive = append(alive, id)
			}
		}
		if len(alive) == 0 {
			// Nobody can take over. The list stays, because one of these has to come back.
			if p.Leader != 0 {
				p.Leader = 0
				p.Epoch++
			}
			continue
		}
		if len(alive) < len(p.InSync) {
			p.InSync = alive
			p.Version++
		}
		if !slices.Contains(alive, p.Leader) {
			p.Leader = s.choose(alive)
			p.Epoch++
		}
	}
}

// choose returns the one that leads the fewest partitions, so that the work of
// a dead broker is spread.
func (s *State) choose(alive []int) int {
	load := map[int]int{}
	for _, p := range s.Partitions {
		load[p.Leader]++
	}
	return slices.MinFunc(alive, func(a, b int) int {
		if load[a] != load[b] {
			return load[a] - load[b]
		}
		return a - b
	})
}
~~~

Read `expire` slowly. It's the most important function of the capstone:

- **Only a living copy that's in sync** may lead. If there's none, the partition has no leader, and nobody can write. That's a decision: rather no answer than a wrong one. Kafka lets you choose the opposite, and calls it an *unclean* election.
- **The list stays as it is if all of its copies are dead.** Otherwise nobody would know any more who has to come back.
- **It runs after every request**, whoever sent it. Two living brokers send beats all the time, so a dead one is found quickly.

`change` has a check that looks like bureaucracy, the `Version`. Think of this order: the leader wants copy 3 off the list, and asks for `[1, 2]`. The message is slow. In the meantime copy 2 dies, and the list becomes `[1, 3]`. Then the old wish arrives. Without the version, it would put a dead copy back on the list, and take off a good one.

`greet` handles a leader that restarts so quickly that nobody misses it. It may have lost what it hadn't synced, so its followers have to compare again. A new epoch makes them do that.

<!-- file: internal/streams/state_test.go -->
~~~go
package streams

import (
	"math/rand/v2"
	"reflect"
	"slices"
	"testing"
)

func beat(s *State, at int64, brokers ...int) {
	for _, id := range brokers {
		if err := s.Apply(at, Request{Kind: "beat", Broker: id, Address: "a", Partitions: 3}); err != nil {
			panic(err)
		}
	}
}

func TestALeaderIsReplacedByACopyInSync(t *testing.T) {
	s := New()
	beat(s, 1000, 1, 2)
	if len(s.Partitions) != 0 {
		t.Fatal("created before all brokers were there")
	}
	beat(s, 1000, 3)
	first := s.Partitions[0]
	if first.Leader != 1 || first.Epoch != 1 {
		t.Fatalf("partition 0 begins with %+v", first)
	}
	// Broker 2 is slow, and its leader takes it off the list.
	drop := Request{Kind: "in_sync", Broker: 1, Partition: 0, Epoch: 1, Version: 1, InSync: []int{1, 3}}
	if err := s.Apply(1100, drop); err != nil {
		t.Fatal(err)
	}
	// Then broker 1 goes quiet. The others live.
	beat(s, 1000+Session, 2, 3)
	if s.Partitions[0].Leader != 1 {
		t.Fatal("a session ends after its time, and not at it")
	}
	beat(s, 1001+Session, 2, 3)
	p := s.Partitions[0]
	if p.Leader != 3 || p.Epoch != 2 || !slices.Equal(p.InSync, []int{3}) {
		t.Fatalf("broker 3 was the only copy in sync: %+v", p)
	}
	// It dies as well. Broker 2 is alive, but it may not have everything.
	beat(s, 3000+Session, 2)
	if p := s.Partitions[0]; p.Leader != 0 || !slices.Equal(p.InSync, []int{3}) {
		t.Fatalf("nobody may lead now: %+v", p)
	}
	beat(s, 3001+Session, 3)
	if s.Partitions[0].Leader != 3 {
		t.Fatal("broker 3 is back, and has everything")
	}
}

func TestALateChangeIsRefused(t *testing.T) {
	s := New()
	beat(s, 1000, 1, 2, 3)
	// The leader wants to drop 3, and has seen version 1. Before that arrives, 2 dies.
	late := Request{Kind: "in_sync", Broker: 1, Partition: 0, Epoch: 1, Version: 1, InSync: []int{1, 2}}
	beat(s, 1002+Session, 1, 3)
	beat(s, 1003+Session, 1, 3)
	before := s.Partitions[0]
	if err := s.Apply(1004+Session, late); err == nil {
		t.Fatalf("brought a dead copy back: %+v", s.Partitions[0])
	}
	if !reflect.DeepEqual(before, s.Partitions[0]) {
		t.Fatal("a refused request changed something")
	}
}

func TestARestartedLeaderGetsANewEpoch(t *testing.T) {
	s := New()
	beat(s, 1000, 1, 2, 3)
	s.Apply(1100, Request{Kind: "beat", Broker: 1, Boot: 7})
	if p := s.Partitions[0]; p.Leader != 1 || p.Epoch != 2 {
		t.Fatalf("broker 1 leads as if nothing had happened: %+v", p)
	}
	if s.Partitions[1].Epoch != 1 {
		t.Fatal("it doesn't lead partition 1")
	}
}

func TestAClockThatIsBehindBringsNobodyBack(t *testing.T) {
	s := New()
	beat(s, 9000, 1, 2, 3)
	beat(s, 9001+Session, 2, 3)
	// The Raft leader changes, and the new one's clock is five seconds behind.
	beat(s, 4000, 2, 3)
	if s.Brokers[1].Alive || s.Partitions[0].Leader == 1 {
		t.Fatalf("broker 1 came back without a word: %+v", s)
	}
}

// Random brokers come, go and ask for changes. The rules must hold after each step.
func TestRulesHold(t *testing.T) {
	leaders := 0
	for seed := range uint64(200) {
		rng := rand.New(rand.NewPCG(seed, 1))
		s, at := New(), int64(0)
		beat(s, 0, 1, 2, 3)
		for range 200 {
			at += rng.Int64N(400)
			before := make([]Partition, len(s.Partitions))
			for i, p := range s.Partitions {
				before[i] = p
				before[i].InSync = slices.Clone(p.InSync)
			}
			broker := rng.IntN(3) + 1
			n := rng.IntN(3)
			if rng.IntN(3) > 0 {
				// Broker 3 is often quiet, so that sessions end.
				if broker != 3 || rng.IntN(4) == 0 {
					beat(s, at, broker)
				}
			} else {
				list := []int{broker, rng.IntN(3) + 1}
				p := s.Partitions[n]
				err := s.Apply(at, Request{Kind: "in_sync", Broker: broker, Partition: n,
					Epoch: p.Epoch - uint64(rng.IntN(2)), Version: p.Version - uint64(rng.IntN(2)), InSync: list})
				if err == nil {
					before[n].InSync = list // The leader has vouched for these.
				}
			}
			for i, p := range s.Partitions {
				old := before[i]
				if p.Leader != 0 && !slices.Contains(p.InSync, p.Leader) {
					t.Fatalf("seed %d: the leader isn't in sync: %+v", seed, p)
				}
				if p.Leader != old.Leader {
					leaders++
					if p.Epoch <= old.Epoch {
						t.Fatalf("seed %d: a new leader in an old epoch: %+v %+v", seed, old, p)
					}
					if p.Leader != 0 && !slices.Contains(old.InSync, p.Leader) {
						t.Fatalf("seed %d: %d wasn't in sync: %+v", seed, p.Leader, old)
					}
				}
				if len(p.InSync) == 0 || p.Epoch < old.Epoch || p.Version < old.Version {
					t.Fatalf("seed %d: %+v after %+v", seed, p, old)
				}
			}
		}
	}
	if leaders < 1000 {
		t.Fatalf("only %d changes of leaders", leaders)
	}
}
~~~

Now let Raft carry it. A new kind of command, with the request as JSON in its value:

<!-- file: internal/metad/streams.go -->
~~~go
package metad

import (
	"encoding/json"

	"switchyard/metad/internal/raft"
	"switchyard/metad/internal/streams"
)

// validStreams accepts a request in Value and nothing else. A time in it would
// be the client's, and only the Raft leader's counts.
func validStreams(c raft.Command) bool {
	return c == raft.Command{Op: "streams", Key: "streams", Value: c.Value} &&
		json.Valid([]byte(c.Value))
}

func (s *state) applyStreams(command raft.Command) Result {
	var request streams.Request
	if err := json.Unmarshal([]byte(command.Value), &request); err != nil {
		return Result{Error: err.Error()}
	}
	result := Result{}
	if err := s.streams.Apply(command.At, request); err != nil {
		result.Error = err.Error()
	}
	// Also after an error: whoever was wrong wants to know how it really is.
	view, err := json.Marshal(s.streams)
	if err != nil {
		return Result{Error: err.Error()}
	}
	result.Streams = (*json.RawMessage)(&view)
	return result
}
~~~

<!-- edit: internal/metad/state.go -->
~~~go

import "switchyard/metad/internal/raft"
~~~

Replace it with:

~~~go

import (
	"encoding/json"

	"switchyard/metad/internal/raft"
	"switchyard/metad/internal/streams"
)
~~~

<!-- edit: internal/metad/state.go -->
~~~go
	Expires int64  `json:"expires,omitempty"`
}
~~~

Replace it with:

~~~go
	Expires int64  `json:"expires,omitempty"`
	// The streams state after a streams request. A pointer, so that results can
	// still be compared with ==.
	Streams *json.RawMessage `json:"streams,omitempty"`
}
~~~

<!-- edit: internal/metad/state.go -->
~~~go
	span    rangeState
}

func newState() *state {
	return &state{values: make(map[string]string), leases: make(map[string]lease), retries: make(map[string]map[string]receipt)}
}
~~~

Replace it with:

~~~go
	span    rangeState
	streams *streams.State
}

func newState() *state {
	return &state{
		values: make(map[string]string), leases: make(map[string]lease),
		retries: make(map[string]map[string]receipt), streams: streams.New(),
	}
}
~~~

<!-- edit: internal/metad/state.go -->
~~~go
		return s.applyLease(entry)
	default:
~~~

Replace it with:

~~~go
		return s.applyLease(entry)
	case "streams":
		return s.applyStreams(command)
	default:
~~~

<!-- edit: internal/metad/lease.go -->
~~~go
	if len(c.Client) > 128 || len(c.Expect) > 512 || (c.Client == "") != (c.Sequence == 0) {
		return false
	}
	if c.Op == "cas" {
~~~

Replace it with:

~~~go
	if len(c.Client) > 128 || len(c.Expect) > 512 || (c.Client == "") != (c.Sequence == 0) {
		return false
	}
	if c.Op == "streams" {
		return validStreams(c)
	}
	if c.Op == "cas" {
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
			default:
				if leaseOperation(p.command.Op) {
					p.command.At = time.Now().UnixMilli()
~~~

Replace it with:

~~~go
			default:
				if leaseOperation(p.command.Op) || p.command.Op == "streams" {
					p.command.At = time.Now().UnixMilli()
~~~

<!-- edit: internal/metad/snapshot_state.go -->
~~~go
	"errors"
)
~~~

Replace it with:

~~~go
	"errors"

	"switchyard/metad/internal/streams"
)
~~~

<!-- edit: internal/metad/snapshot_state.go -->
~~~go
	Range   rangeState
}
~~~

Replace it with:

~~~go
	Range   rangeState
	Streams *streams.State `json:",omitempty"`
}
~~~

<!-- edit: internal/metad/snapshot_state.go -->
~~~go
		Version: 1, Values: s.values, Retries: s.retries, Now: s.now, Range: s.span,
		Leases: make(map[string]leaseRecord, len(s.leases)),
	}
~~~

Replace it with:

~~~go
		Version: 1, Values: s.values, Retries: s.retries, Now: s.now, Range: s.span,
		Streams: s.streams,
		Leases:  make(map[string]leaseRecord, len(s.leases)),
	}
~~~

<!-- edit: internal/metad/snapshot_state.go -->
~~~go
	s.values, s.retries, s.now, s.span = snapshot.Values, snapshot.Retries, snapshot.Now, snapshot.Range
	for key, l := range snapshot.Leases {
~~~

Replace it with:

~~~go
	s.values, s.retries, s.now, s.span = snapshot.Values, snapshot.Retries, snapshot.Now, snapshot.Range
	if snapshot.Streams != nil {
		s.streams = snapshot.Streams
	}
	for key, l := range snapshot.Leases {
~~~

The snapshot is easy to forget. Without it, everything works until a peer restarts, or falls behind and gets a snapshot. Then it has no brokers and no partitions, and applies the next entry to nothing:

<!-- file: internal/metad/streams_test.go -->
~~~go
package metad

import (
	"encoding/json"
	"fmt"
	"testing"

	"switchyard/metad/internal/raft"
	"switchyard/metad/internal/streams"
)

func TestStreamsSurviveASnapshot(t *testing.T) {
	s := newState()
	index := 0
	send := func(s *state, at int64, value string) streams.State {
		t.Helper()
		index++
		command := raft.Command{Op: "streams", Key: "streams", Value: value}
		if !validCommand(command) {
			t.Fatalf("refused %s", value)
		}
		command.At = at
		result := s.apply(raft.Applied{Index: index, Entry: raft.Entry{Command: command}})
		var view streams.State
		if result.Error != "" {
			t.Fatal(result.Error)
		}
		if err := json.Unmarshal(*result.Streams, &view); err != nil {
			t.Fatal(err)
		}
		return view
	}
	beat := `{"kind":"beat","broker":%d,"address":"127.0.0.1:770%[1]d","partitions":2}`
	for id := 1; id <= 3; id++ {
		send(s, 1000, fmt.Sprintf(beat, id))
	}
	data, err := s.encode()
	if err != nil {
		t.Fatal(err)
	}
	restored, err := decodeState(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, copy := range []*state{s, restored} {
		view := send(copy, 1001+streams.Session, fmt.Sprintf(beat, 2))
		if p := view.Partitions[0]; p.Leader != 2 || p.Epoch != 2 {
			t.Fatalf("broker 1 is gone, and partition 0 has %+v", p)
		}
	}
	if validCommand(raft.Command{Op: "streams", Key: "streams", Value: "{}", At: 5}) {
		t.Fatal("took a time from a client")
	}
}
~~~

~~~bash
go vet ./... && go test -v ./internal/streams | grep '^---'
~~~

<!-- run: go vet ./... && go test -race -count=1 ./internal/... -->

~~~text
--- PASS: TestALeaderIsReplacedByACopyInSync 
--- PASS: TestALateChangeIsRefused 
--- PASS: TestARestartedLeaderGetsANewEpoch 
--- PASS: TestAClockThatIsBehindBringsNobodyBack 
--- PASS: TestRulesHold 
ok  	switchyard/metad/internal/streams	0.038s
~~~

### Step 2: Remember the epochs

The log needs to know where each epoch began. It learns that as it learned about the producers: from the batches, with a small file that saves time. So both live together now:

<!-- file: stream/src/known.rs -->
~~~rust
//! What the log remembers about its own past: its producers, and who led it when.

use std::{
    io,
    path::{Path, PathBuf},
};

use crate::{batch::Batch, checked, producers::Producers};

#[derive(Default, Debug)]
pub struct Known {
    pub producers: Producers,
    /// Every epoch that has a batch in the log, with the offset of its first one.
    epochs: Vec<(u64, u64)>,
}

impl Known {
    pub fn note(&mut self, batch: &Batch) {
        self.producers.note(batch);
        if self
            .epochs
            .last()
            .is_none_or(|(last, _)| *last < batch.epoch)
        {
            self.epochs.push((batch.epoch, batch.first));
        }
    }

    pub fn last_epoch(&self) -> u64 {
        self.epochs.last().map_or(0, |(epoch, _)| *epoch)
    }

    /// The last epoch that isn't after this one, and where it ended. `end` is the log's end.
    pub fn end_of(&self, epoch: u64, end: u64) -> (u64, u64) {
        let after = self.epochs.partition_point(|(known, _)| *known <= epoch);
        let end = self.epochs.get(after).map_or(end, |(_, first)| *first);
        match after {
            0 => (0, end),
            _ => (self.epochs[after - 1].0, end),
        }
    }

    pub fn save(&mut self, dir: &Path, base: u64) -> io::Result<()> {
        self.producers.save(&path(dir, base, "producers"))?;
        let numbers = self
            .epochs
            .iter()
            .flat_map(|(epoch, first)| [*epoch, *first]);
        checked::save(&path(dir, base, "epochs"), &checked::numbers(numbers))
    }

    pub fn load(dir: &Path, base: u64) -> Option<Self> {
        let producers = Producers::load(&path(dir, base, "producers"))?;
        let epochs = checked::load(&path(dir, base, "epochs")).ok()??;
        let epochs = checked::groups(&epochs).into_iter();
        Some(Self {
            producers,
            epochs: epochs.map(|[epoch, first]| (epoch, first)).collect(),
        })
    }

    pub fn remove(dir: &Path, base: u64) -> io::Result<()> {
        checked::remove(&path(dir, base, "producers"))?;
        checked::remove(&path(dir, base, "epochs"))
    }
}

/// What the log knew when the segment with this offset began.
fn path(dir: &Path, base: u64, kind: &str) -> PathBuf {
    dir.join(format!("{base:020}.{kind}"))
}
~~~

And `cut` takes back the end of a log:

<!-- edit: stream/src/log.rs -->
~~~rust
    batch::{self, Batch},
    checked,
    producers::Producers,
    segment::Segment,
~~~

Replace it with:

~~~rust
    batch::{self, Batch},
    known::Known,
    segment::Segment,
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
    last: Segment,
    producers: Producers,
    /// A write or a sync failed, so nobody knows how the last file ends.
~~~

Replace it with:

~~~rust
    last: Segment,
    known: Known,
    /// A write or a sync failed, so nobody knows how the last file ends.
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        }
        let mut producers = Producers::default();
        let last = match files.last() {
            Some((base, path)) => {
                producers = known_producers(&dir, *base, &sealed)?;
                Segment::open_last(path, *base, config.spacing, |batch| producers.note(batch))?
            }
~~~

Replace it with:

~~~rust
        }
        let mut known = Known::default();
        let last = match files.last() {
            Some((base, path)) => {
                known = learn(&dir, *base, &sealed)?;
                Segment::open_last(path, *base, config.spacing, |batch| known.note(batch))?
            }
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
            last,
            producers,
            failed: false,
~~~

Replace it with:

~~~rust
            last,
            known,
            failed: false,
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        }
        if let Some(first) = self.producers.check(&new).map_err(refused)? {
            return Ok(first);
~~~

Replace it with:

~~~rust
        }
        if let Some(first) = self.known.producers.check(&new).map_err(refused)? {
            return Ok(first);
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
                let base = log.end();
                log.producers.save(&producers_path(&log.dir, base))?;
                let next = Segment::create(&log.dir, base)?;
                checked::remove(&producers_path(&log.dir, log.last.base))?;
                log.sealed.push(Arc::new(mem::replace(&mut log.last, next)));
~~~

Replace it with:

~~~rust
                let base = log.end();
                log.known.save(&log.dir, base)?;
                let next = Segment::create(&log.dir, base)?;
                Known::remove(&log.dir, log.last.base)?;
                log.sealed.push(Arc::new(mem::replace(&mut log.last, next)));
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        })?;
        self.producers.note(&batch);
        Ok(())
~~~

Replace it with:

~~~rust
        })?;
        self.known.note(&batch);
        Ok(())
~~~

<!-- edit: stream/src/log.rs -->
~~~rust

    pub fn sealed(&self) -> &[Arc<Segment>] {
~~~

Replace it with:

~~~rust

    /// Takes back everything from `offset` on, where a batch has to begin.
    pub fn cut(&mut self, offset: u64) -> io::Result<()> {
        if offset >= self.end() {
            return Ok(());
        }
        self.exists(offset)?;
        self.guarded(|log| {
            // Whole files first, and from the end. A crash must not leave a hole.
            while log.last.base > offset {
                log.last.delete()?;
                Known::remove(&log.dir, log.last.base)?;
                let before = log.sealed.pop().expect("a file with this offset");
                log.last =
                    Segment::open_last(&before.path, before.base, log.config.spacing, |_| {})?;
            }
            if let Some((place, _)) = log.last.find(offset)? {
                log.last.shorten(place)?;
            }
            // The producers and epochs of the part that's gone must be forgotten with it. So
            // we learn everything again.
            log.known = learn(&log.dir, log.last.base, &log.sealed)?;
            let (path, base) = (log.last.path.clone(), log.last.base);
            let known = &mut log.known;
            log.last =
                Segment::open_last(&path, base, log.config.spacing, |batch| known.note(batch))?;
            Ok(())
        })
    }

    pub fn known(&self) -> &Known {
        &self.known
    }

    pub fn sealed(&self) -> &[Arc<Segment>] {
~~~

<!-- edit: stream/src/log.rs -->
~~~rust

/// What the log knew about its producers when the segment with this offset began.
fn producers_path(dir: &Path, base: u64) -> PathBuf {
    dir.join(format!("{base:020}.producers"))
}

fn known_producers(dir: &Path, base: u64, sealed: &[Arc<Segment>]) -> io::Result<Producers> {
    let path = producers_path(dir, base);
    if let Some(producers) = Producers::load(&path) {
        return Ok(producers);
    }
    // The file is only a help. Everything in it is in the log as well.
    let mut producers = Producers::default();
    for segment in sealed {
        segment.read(segment.base, |found| {
            producers.note(&found.batch);
            true
        })?;
    }
    producers.save(&path)?;
    Ok(producers)
}
~~~

Replace it with:

~~~rust

fn learn(dir: &Path, base: u64, sealed: &[Arc<Segment>]) -> io::Result<Known> {
    if let Some(known) = Known::load(dir, base) {
        return Ok(known);
    }
    // The files are only a help. Everything in them is in the log as well.
    let mut known = Known::default();
    for segment in sealed {
        segment.read(segment.base, |found| {
            known.note(&found.batch);
            true
        })?;
    }
    known.save(dir, base)?;
    Ok(known)
}
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
    pub file: Arc<File>,
    path: PathBuf,
    /// Pairs of an offset and its place in the file, far apart, in order.
~~~

Replace it with:

~~~rust
    pub file: Arc<File>,
    pub path: PathBuf,
    /// Pairs of an offset and its place in the file, far apart, in order.
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust

    /// Puts a synced successor in its place. Whoever still reads the old file can finish.
~~~

Replace it with:

~~~rust

    /// Cuts the file off at this place. The segment has to be opened again.
    pub fn shorten(&self, place: u64) -> io::Result<()> {
        checked::remove(&self.index_path())?;
        self.file.set_len(place)?;
        self.file.sync_data()
    }

    /// Puts a synced successor in its place. Whoever still reads the old file can finish.
~~~

Files go from the end to the front, for the same reason that retention goes from the front to the end: never a hole. And look at the last part. After a cut, everything that was *learned* from the part that's gone is wrong. The producer of `cat` sends it again to the new leader. If this broker leads later, and still believes that it has the batch, it answers "I have that" for something that no longer exists. So `known` is thrown away and learned again.

### Step 3: Ask, and obey

The metadata group speaks HTTP over a Unix socket. For one kind of request you don't need a library:

<!-- file: stream/Cargo.toml -->
~~~toml
[package]
name = "stream"
version = "0.1.0"
edition = "2024"
rust-version = "1.89"

[dependencies]
klog = { path = "../klog" }
libc = "0.2"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
~~~

<!-- file: stream/Cargo.lock -->
~~~toml
# This file is automatically @generated by Cargo.
# It is not intended for manual editing.
version = 4

[[package]]
name = "itoa"
version = "1.0.19"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "3bd1574e617a9a6c1f8f8181bd7e841e1f20e4277607ef28945765188d6284d4"

[[package]]
name = "klog"
version = "0.1.0"

[[package]]
name = "libc"
version = "0.2.192"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8cccbe505377e09edd634cc071be482879f2a2c6e8503a71693da34dba924308"

[[package]]
name = "memchr"
version = "2.8.4"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4566d79b1fa17cb1520b5ec00f8d8865b2121b8e2e27a6ebbac504f45d86eb36"

[[package]]
name = "proc-macro2"
version = "1.0.109"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "34611df00ec4384840ce3db3961b9140195898b223594a99760834a95c39a2b0"
dependencies = [
 "unicode-ident",
]

[[package]]
name = "quote"
version = "1.0.47"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "1fbf4db142a473a8d80c26bbf18454ed458bf8d26c8219c331daecfdbd079001"
dependencies = [
 "proc-macro2",
]

[[package]]
name = "serde"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8437a8b4601ee770ce0c773480d21c760ee62f8fd64acfa662c4ab70a984f7a9"
dependencies = [
 "serde_core",
 "serde_derive",
]

[[package]]
name = "serde_core"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "10d1b8f4d9b0d838d1d99669695e4f1624eee663c864b8082bf19e9ee97d9d28"
dependencies = [
 "serde_derive",
]

[[package]]
name = "serde_derive"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "b0ae7ca74a3d1f19b1f0505dd53c9be96d8f4b54175516764124da7422cfb85e"
dependencies = [
 "proc-macro2",
 "quote",
 "syn",
]

[[package]]
name = "serde_json"
version = "1.0.157"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "debc07d7854b58dfc9e9b75c1ed833dbc8fa7e5a1458fc0c7e33d217567eb9cc"
dependencies = [
 "itoa",
 "memchr",
 "serde",
 "serde_core",
 "zmij",
]

[[package]]
name = "stream"
version = "0.1.0"
dependencies = [
 "klog",
 "libc",
 "serde",
 "serde_json",
]

[[package]]
name = "syn"
version = "3.0.10"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4ae9ccbea3a7b0b09443036490c8f34a8b1b760fd345e5c0dae0aac718faea79"
dependencies = [
 "proc-macro2",
 "quote",
 "unicode-ident",
]

[[package]]
name = "unicode-ident"
version = "1.0.27"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a2c754d6c33795a1c324727428e5a7dedb5b06195f9890bdbcba760d3e246563"

[[package]]
name = "zmij"
version = "1.0.23"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "29666d0abbfad1e3dc4dcf6144730dd3a3ab225bbbdac83319345b1b44ccfc1b"
~~~

<!-- file: stream/src/controller.rs -->
~~~rust
//! Asks the metadata group (metad, in Go) who leads what, and tells it that we're alive.

use std::{
    collections::HashMap,
    io::{self, Read, Write},
    os::unix::net::UnixStream,
    path::PathBuf,
    time::Duration,
};

use serde::{Deserialize, Serialize};

#[derive(Serialize, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Request<'a> {
    Beat {
        broker: u64,
        address: &'a str,
        boot: u64,
        partitions: u32,
    },
    /// From a leader: these copies are in sync now. `version` is the list it knows.
    InSync {
        broker: u64,
        partition: u32,
        epoch: u64,
        version: u64,
        in_sync: Vec<u64>,
    },
}

#[derive(Deserialize, Clone, Debug, Default)]
pub struct View {
    pub brokers: HashMap<u64, BrokerInfo>,
    pub partitions: Option<Vec<PartitionInfo>>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct BrokerInfo {
    pub address: String,
    pub alive: bool,
}

#[derive(Deserialize, Clone, Debug)]
pub struct PartitionInfo {
    pub leader: u64,
    pub epoch: u64,
    pub version: u64,
    pub in_sync: Vec<u64>,
}

#[derive(Deserialize, Default)]
struct Answer {
    streams: Option<View>,
    leader: Option<usize>,
}

pub struct Controller {
    /// The sockets of the group's members, in the order of their numbers.
    peers: Vec<PathBuf>,
    /// The one that answered last. Probably it still leads the group.
    leader: usize,
}

impl Controller {
    pub fn new(peers: Vec<PathBuf>) -> Self {
        Self { peers, leader: 0 }
    }

    /// Returns how things are after the request, whether it was granted or not.
    pub fn ask(&mut self, request: &Request) -> io::Result<View> {
        let value = serde_json::to_string(request)?;
        let command = serde_json::json!({ "Op": "streams", "Key": "streams", "Value": value });
        let command = command.to_string();
        let mut last = io::Error::other("no metad to ask");
        for _ in 0..2 * self.peers.len() {
            match post(&self.peers[self.leader], &command) {
                Ok(Answer {
                    streams: Some(view),
                    ..
                }) => return Ok(view),
                Ok(Answer {
                    leader: Some(other),
                    ..
                }) if (1..=self.peers.len()).contains(&other) => {
                    self.leader = other - 1; // It knows who leads.
                    continue;
                }
                Ok(_) => last = io::Error::other("metad has no leader"),
                Err(error) => last = error,
            }
            self.leader = (self.leader + 1) % self.peers.len();
        }
        Err(last)
    }
}

/// One request, one connection. With HTTP/1.0, the end of the answer is the end of the
/// connection, so there are no lengths and chunks to understand.
fn post(socket: &PathBuf, body: &str) -> io::Result<Answer> {
    let mut stream = UnixStream::connect(socket)?;
    stream.set_read_timeout(Some(Duration::from_millis(1000)))?;
    stream.set_write_timeout(Some(Duration::from_millis(1000)))?;
    let length = body.len();
    let head = format!("POST /command HTTP/1.0\r\nHost: metad\r\nContent-Length: {length}\r\n\r\n");
    stream.write_all(format!("{head}{body}").as_bytes())?;
    let mut answer = String::new();
    stream.read_to_string(&mut answer)?;
    let (_, body) = answer.split_once("\r\n\r\n").unwrap_or_default();
    Ok(serde_json::from_str(body).unwrap_or_default()) // An error page isn't JSON.
}
~~~

<!-- file: stream/src/member.rs -->
~~~rust
//! Keeps a broker in the cluster: says that it's alive, and takes the roles that it's given.

use std::{
    fs::File,
    io::{self, Read},
    sync::Arc,
    thread,
    time::Duration,
};

use crate::{
    broker::Broker,
    controller::{Controller, Request, View},
};

/// Five of these fit into a session, so that one or two can get lost.
const EVERY: Duration = Duration::from_millis(300);

pub fn start(
    broker: Arc<Broker>,
    me: u64,
    address: String,
    mut controller: Controller,
) -> io::Result<()> {
    let mut boot = [0; 4];
    File::open("/dev/urandom")?.read_exact(&mut boot)?;
    let boot = u64::from(u32::from_le_bytes(boot));
    // Until we know better, nobody leads anything.
    for partition in broker.partitions() {
        partition.wait_for_role(me)?;
    }
    thread::spawn(move || {
        loop {
            if let Err(error) = round(&broker, me, &address, boot, &mut controller) {
                eprintln!("no news from metad: {error}");
            }
            thread::sleep(EVERY);
        }
    });
    Ok(())
}

fn round(
    broker: &Broker,
    me: u64,
    address: &str,
    boot: u64,
    controller: &mut Controller,
) -> io::Result<()> {
    let partitions = broker.partitions().len() as u32;
    let beat = Request::Beat {
        broker: me,
        address,
        boot,
        partitions,
    };
    obey(broker, me, &controller.ask(&beat)?)?;
    for partition in broker.partitions() {
        // Is there a copy that's too slow, or one that has caught up?
        if let Some((epoch, version, in_sync)) = partition.wish() {
            let request = Request::InSync {
                broker: me,
                partition: partition.number,
                epoch,
                version,
                in_sync,
            };
            obey(broker, me, &controller.ask(&request)?)?;
        }
    }
    Ok(())
}

fn obey(broker: &Broker, me: u64, view: &View) -> io::Result<()> {
    let roles = view.partitions.iter().flatten();
    for (partition, info) in broker.partitions().iter().zip(roles) {
        let leader = view.brokers.get(&info.leader);
        partition.obey(me, info, leader.map_or("", |leader| &leader.address))?;
    }
    Ok(())
}
~~~

If metad can't be reached, the broker goes on in its old role. Isn't that dangerous? Work it out for a leader that's cut off from the group, before you open the answer.

<details>
<summary>Answer</summary>

After 1.5 seconds the group makes somebody else the leader. The followers hear of it and go to the new one. The old leader still believes that it leads, but its list still has the others on it, and they no longer ask it for anything. So its high mark stands still, and it can't promise anything any more. It can't make the list shorter either, because for that it would need the group. It can still *show* old records to readers. They're all correct, just not the newest ones.

</details>

### Step 4: Wishes, and a place on the list

<!-- edit: stream/src/replica.rs -->
~~~rust

use std::{collections::HashMap, fs::File, io, ops::Deref, ops::DerefMut, sync::Arc};

use crate::log::Log;
~~~

Replace it with:

~~~rust

use std::{
    collections::HashMap,
    fs::File,
    io,
    ops::{Deref, DerefMut},
    sync::Arc,
    time::{Duration, Instant},
};

use crate::log::Log;

/// A copy that hasn't caught up for so long is taken off the list.
const SLOW: Duration = Duration::from_millis(1500);
~~~

<!-- edit: stream/src/replica.rs -->
~~~rust
    Leader { in_sync: Vec<u64> },
    /// Copies what the leader at this address has.
    Follower { leader: String },
~~~

Replace it with:

~~~rust
    Leader { in_sync: Vec<u64> },
    /// Copies what the leader at this address has. If it's empty, there's none.
    Follower { leader: String },
~~~

<!-- edit: stream/src/replica.rs -->
~~~rust
    high: u64,
    /// How far the others are, as they've told us in this epoch.
    others: HashMap<u64, u64>,
}
~~~

Replace it with:

~~~rust
    high: u64,
    /// How far the others are, as they've told us in this epoch, and when they last had
    /// everything.
    others: HashMap<u64, (u64, Instant)>,
    /// Which list of copies this is. The controller counts them.
    version: u64,
    /// A copy that we want on the list. It counts from the moment when we ask.
    joining: Option<u64>,
    /// Where our log ended when we became the leader.
    began: u64,
}
~~~

<!-- edit: stream/src/replica.rs -->
~~~rust
            others: HashMap::new(),
        }
~~~

Replace it with:

~~~rust
            others: HashMap::new(),
            version: 0,
            joining: None,
            began: 0,
        }
~~~

<!-- edit: stream/src/replica.rs -->
~~~rust
        self.others.clear();
        self.high = self.log.start();
~~~

Replace it with:

~~~rust
        self.others.clear();
        (self.version, self.joining, self.began) = (0, None, self.log.end());
        if let Role::Leader { in_sync } = &self.role {
            let now = Instant::now(); // Everyone gets some time to report.
            self.others = in_sync.iter().map(|copy| (*copy, (0, now))).collect();
        }
        self.high = self.log.start();
~~~

<!-- edit: stream/src/replica.rs -->
~~~rust
        }
        self.others.insert(replica, offset);
        self.settle();
~~~

Replace it with:

~~~rust
        }
        let now = Instant::now();
        let before = self.others.get(&replica).map(|(_, had_all)| *had_all);
        let had_all = if offset >= self.safe {
            Some(now)
        } else {
            before
        };
        self.others
            .insert(replica, (offset, had_all.unwrap_or(now)));
        self.settle();
~~~

<!-- edit: stream/src/replica.rs -->
~~~rust
            me if me == self.me => self.safe,
            other => self.others.get(&other).copied().unwrap_or(0),
        };
        let slowest = in_sync.iter().map(position).min().unwrap_or(0);
        self.high = self.high.max(slowest);
    }
~~~

Replace it with:

~~~rust
            me if me == self.me => self.safe,
            other => self.others.get(&other).map_or(0, |(offset, _)| *offset),
        };
        let counted = in_sync.iter().chain(&self.joining);
        let slowest = counted.map(position).min().unwrap_or(0);
        self.high = self.high.max(slowest);
    }

    /// The controller has decided on a list of copies.
    pub fn agree(&mut self, version: u64, list: &[u64]) {
        if let Role::Leader { in_sync } = &mut self.role
            && version > self.version
        {
            (*in_sync, self.version, self.joining) = (list.to_vec(), version, None);
            self.settle();
        }
    }

    /// The list that this leader would like to have, if it's another one: without a copy that
    /// is too slow, or with one that has caught up.
    pub fn wish(&mut self) -> Option<(u64, u64, Vec<u64>)> {
        let Role::Leader { in_sync } = &self.role else {
            return None;
        };
        let slow = |copy: &u64| {
            let known = self.others.get(copy);
            *copy != self.me && known.is_none_or(|(_, had_all)| had_all.elapsed() > SLOW)
        };
        let mut list: Vec<_> = in_sync.iter().copied().filter(|c| !slow(c)).collect();
        // A new leader's high mark starts at zero, and says nothing at first. But all that was
        // ever promised is in the log that it began with.
        let enough = self.high.max(self.began);
        let ready = self.others.iter().find(|(copy, (offset, _))| {
            !in_sync.contains(copy) && *offset >= enough && !slow(copy)
        });
        if self.joining.is_none() {
            self.joining = ready.map(|(copy, _)| *copy);
        }
        list.extend(self.joining);
        list.sort();
        (list != *in_sync).then_some((self.epoch, self.version, list))
    }
~~~

<!-- edit: stream/src/replica.rs -->
~~~rust
        self.epoch
    }
~~~

Replace it with:

~~~rust
        self.epoch
    }

    /// Takes back what a new leader doesn't have.
    pub fn cut(&mut self, offset: u64) -> io::Result<()> {
        self.log.cut(offset)?;
        self.safe = self.safe.min(self.log.end());
        Ok(())
    }
~~~

A leader watches how its followers do, and tells the controller what it wants: one that's too slow off the list, or one that has caught up onto it. The two directions follow different rules:

- **Off the list: only when the controller has agreed.** Until then, the old list counts. If the leader went ahead, and died before the controller knew, the slow copy could be made the leader, without the last batches.
- **On the list: from the moment of asking.** The answer may take a while, and in the meantime the controller could already choose the new one. So the leader counts it early.

Both mean the same: when in doubt, the leader waits for *more* copies.

`began` is the trap. A new leader's high mark starts at zero, since nobody has reported yet. A copy that's far behind is above zero easily. But everything that was ever promised is in the log that the leader began with, so that's the least that a copy must have.

### Step 5: Find the place where the pasts part

<!-- edit: stream/src/partition.rs -->
~~~rust
    client::Client,
    log::{Chunk, Log},
~~~

Replace it with:

~~~rust
    client::Client,
    controller::PartitionInfo,
    log::{Chunk, Log},
~~~

<!-- edit: stream/src/partition.rs -->
~~~rust

/// How long a producer waits until enough copies have its batch.
const PATIENCE: Duration = Duration::from_secs(3);
/// How long a follower waits for news, and how long it rests after an error.
~~~

Replace it with:

~~~rust

/// How long a follower waits for news, and how long it rests after an error.
~~~

<!-- edit: stream/src/partition.rs -->
~~~rust
    needed: usize,
}
~~~

Replace it with:

~~~rust
    needed: usize,
    /// How long a producer waits until enough copies have its batch.
    pub patience: Duration,
}
~~~

<!-- edit: stream/src/partition.rs -->
~~~rust
            needed,
        }
~~~

Replace it with:

~~~rust
            needed,
            patience: Duration::from_secs(3),
        }
~~~

<!-- edit: stream/src/partition.rs -->
~~~rust

        let until = Instant::now() + PATIENCE;
        let mut replica = self.shared.lock();
~~~

Replace it with:

~~~rust

        let until = Instant::now() + self.patience;
        let mut replica = self.shared.lock();
~~~

<!-- edit: stream/src/partition.rs -->
~~~rust
        self.shared.grew.notify_all();
        if let Role::Follower { leader } = role {
            let partition = self.clone();
~~~

Replace it with:

~~~rust
        self.shared.grew.notify_all();
        if let Role::Follower { leader } = role
            && !leader.is_empty()
        {
            let partition = self.clone();
~~~

<!-- edit: stream/src/partition.rs -->
~~~rust

    fn follow(&self, me: u64, epoch: u64, leader: &str) -> io::Result<()> {
~~~

Replace it with:

~~~rust

    /// Before the first word from the controller, we neither lead nor follow.
    pub fn wait_for_role(&self, me: u64) -> io::Result<()> {
        let leader = String::new();
        self.assume(me, 0, Role::Follower { leader })
    }

    /// Does what the controller says, if it's news.
    pub fn obey(&self, me: u64, info: &PartitionInfo, leader: &str) -> io::Result<()> {
        if info.epoch > self.shared.lock().epoch() {
            let role = if info.leader == me {
                let in_sync = info.in_sync.clone();
                Role::Leader { in_sync }
            } else {
                let leader = leader.to_string();
                Role::Follower { leader }
            };
            self.assume(me, info.epoch, role)?;
        }
        let mut replica = self.shared.lock();
        if replica.epoch() == info.epoch {
            replica.agree(info.version, &info.in_sync);
            self.shared.grew.notify_all();
        }
        Ok(())
    }

    pub fn wish(&self) -> Option<(u64, u64, Vec<u64>)> {
        self.shared.lock().wish()
    }

    /// For followers: the last epoch of our log that isn't after `last`, and where it ended.
    pub fn past(&self, epoch: u64, last: u64) -> io::Result<(u64, u64)> {
        let replica = self.shared.lock();
        match replica.role() {
            Role::Leader { .. } if replica.epoch() == epoch => {
                Ok(replica.known().end_of(last, replica.end()))
            }
            _ => Err(not_leader()),
        }
    }

    /// Finds the place where our log and the leader's part, and takes back what comes after.
    fn align(&self, client: &mut Client, epoch: u64) -> io::Result<()> {
        loop {
            let last = self.shared.lock().known().last_epoch();
            let (shared, end) = client.past(epoch, last)?;
            let mut replica = self.shared.lock();
            if replica.epoch() != epoch {
                return Err(not_leader());
            }
            // Our own epochs after the shared one are a past that the leader doesn't know.
            let (_, ours) = replica.known().end_of(shared, replica.end());
            let (number, before, after) = (self.number, replica.end(), ours.min(end));
            if after < before {
                eprintln!("partition {number}: takes back {after} to {}", before - 1);
            }
            replica.cut(after)?;
            if shared == last {
                return Ok(());
            }
        }
    }

    fn follow(&self, me: u64, epoch: u64, leader: &str) -> io::Result<()> {
~~~

<!-- edit: stream/src/partition.rs -->
~~~rust
        client.partition = self.number;
        loop {
~~~

Replace it with:

~~~rust
        client.partition = self.number;
        self.align(&mut client, epoch)?;
        loop {
~~~

`align` is the question from the pattern. It may take several rounds, if a broker missed several leaders: each time, both go back to the last epoch that both know.

One more question in the protocol, and `logd` joins the cluster:

<!-- edit: stream/src/protocol.rs -->
~~~rust
    },
    /// Where does the log start?
~~~

Replace it with:

~~~rust
    },
    /// My log ends in this epoch. Where did it end in yours?
    Past {
        partition: u32,
        epoch: u64,
        last: u64,
    },
    /// Where does the log start?
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
    Places(Vec<Place>),
    /// The request makes no sense, and won't make more sense later.
~~~

Replace it with:

~~~rust
    Places(Vec<Place>),
    /// An epoch, and the offset where it ended.
    Past(u64, u64),
    /// The request makes no sense, and won't make more sense later.
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            }
            Self::Start { partition } => with(3, &[partition.into()], b""),
~~~

Replace it with:

~~~rust
            }
            Self::Past {
                partition,
                epoch,
                last,
            } => with(11, &[partition.into(), epoch, last], b""),
            Self::Start { partition } => with(3, &[partition.into()], b""),
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            5 => Self::Partitions,
            10 => Self::Copy {
~~~

Replace it with:

~~~rust
            5 => Self::Partitions,
            11 => Self::Past {
                partition: small(number()?)?,
                epoch: number()?,
                last: number()?,
            },
            10 => Self::Copy {
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            Self::Places(places) => (3, numbers(places.iter().flat_map(Place::numbers))),
            Self::Refused(why) => (4, why.clone().into_bytes()),
~~~

Replace it with:

~~~rust
            Self::Places(places) => (3, numbers(places.iter().flat_map(Place::numbers))),
            Self::Past(epoch, end) => (5, numbers([*epoch, *end])),
            Self::Refused(why) => (4, why.clone().into_bytes()),
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            4 => Some(Self::Refused(text())),
            _ => None,
~~~

Replace it with:

~~~rust
            4 => Some(Self::Refused(text())),
            5 => {
                let [epoch, end] = *groups(rest).first()?;
                Some(Self::Past(epoch, end))
            }
            _ => None,
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
        }
        Request::Start { partition } => {
~~~

Replace it with:

~~~rust
        }
        Request::Past {
            partition,
            epoch,
            last,
        } => {
            let (epoch, end) = broker.partition(partition)?.past(epoch, last)?;
            Response::Past(epoch, end)
        }
        Request::Start { partition } => {
~~~

<!-- edit: stream/src/client.rs -->
~~~rust

    /// What a leader has after `offset`, for a follower that has everything before it.
~~~

Replace it with:

~~~rust

    /// The last epoch of the leader's log that isn't after `last`, and where it ended.
    pub fn past(&mut self, epoch: u64, last: u64) -> io::Result<(u64, u64)> {
        let partition = self.partition;
        let request = Request::Past {
            partition,
            epoch,
            last,
        };
        match self.ask(request)? {
            Response::Past(epoch, end) => Ok((epoch, end)),
            _ => Err(another()),
        }
    }

    /// What a leader has after `offset`, for a follower that has everything before it.
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod consumer;
pub mod groups;
pub mod log;
pub mod meter;
~~~

Replace it with:

~~~rust
pub mod consumer;
pub mod controller;
pub mod groups;
mod known;
pub mod log;
pub mod member;
pub mod meter;
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
//!
//! For three copies of each partition, start one with id=1 copies=3, and two others with
//! id=2 leader=PORT and id=3 leader=PORT, where PORT is that of the first.

use std::{
    collections::HashMap, env, io, net::TcpListener, path::Path, sync::Arc, thread, time::Duration,
};
~~~

Replace it with:

~~~rust
//!
//! For a cluster of three, give each one its id=N, and the sockets of the metadata group:
//! metad=PATH,PATH,PATH

use std::{
    collections::HashMap,
    env, io,
    net::TcpListener,
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::Duration,
};
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
    cleaner::{Cleaner, Rules},
    log::Config,
    replica::Role,
    server,
    writer::now,
};

const OPTIONS: [&str; 9] = [
    "partitions",
~~~

Replace it with:

~~~rust
    cleaner::{Cleaner, Rules},
    controller::Controller,
    log::Config,
    member, server,
    writer::now,
};

const OPTIONS: [&str; 8] = [
    "partitions",
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
    "id",
    "copies",
    "leader",
];
~~~

Replace it with:

~~~rust
    "id",
    "metad",
];
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
    };
    let mut numbers = HashMap::new();
    for option in options {
~~~

Replace it with:

~~~rust
    };
    let (mut numbers, mut metad) = (HashMap::new(), Vec::new());
    for option in options {
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
            return Err(io::Error::other(format!("no option {name}")));
        }
~~~

Replace it with:

~~~rust
            return Err(io::Error::other(format!("no option {name}")));
        }
        if name == "metad" {
            metad = number.split(',').map(PathBuf::from).collect();
            continue;
        }
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
    let partitions = number("partitions").unwrap_or(1) as u32;
    let copies = number("copies").unwrap_or(1);
    let needed = if copies > 1 { 2 } else { 1 };
    let broker = Broker::with_copies(Path::new(dir), partitions, config, session, needed)?;
    let broker = Arc::new(broker);
    if let Some(id) = number("id") {
        let role = match number("leader") {
            Some(port) => Role::Follower {
                leader: format!("127.0.0.1:{port}"),
            },
            None => Role::Leader {
                in_sync: (1..=copies).collect(),
            },
        };
        for partition in broker.partitions() {
            partition.assume(id, 1, role.clone())?;
        }
    }
    let readers = broker
~~~

Replace it with:

~~~rust
    let partitions = number("partitions").unwrap_or(1) as u32;
    // A batch that's only on one disk isn't safe, if there are three.
    let needed = if metad.is_empty() { 1 } else { 2 };
    let broker = Broker::with_copies(Path::new(dir), partitions, config, session, needed)?;
    let broker = Arc::new(broker);
    let readers = broker
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
    });
    server::serve(listener, broker)
~~~

Replace it with:

~~~rust
    });
    if !metad.is_empty() {
        let id = number("id").ok_or(io::Error::other("metad= needs id="))?;
        member::start(broker.clone(), id, address.clone(), Controller::new(metad))?;
    }
    server::serve(listener, broker)
~~~

### Step 6: Test it

<!-- file: stream/tests/lead.rs -->
~~~rust
use std::{
    collections::BTreeMap,
    fs,
    net::TcpListener,
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use stream::{
    batch::{Batch, Record, pack},
    broker::Broker,
    controller::PartitionInfo,
    log::{Config, Log},
    partition::Partition,
    server,
};

const SMALL: Config = Config {
    segment: 1500,
    spacing: 300,
};

struct Random(u64);

impl Random {
    fn below(&mut self, limit: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        (self.0 >> 33) % limit
    }
}

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("stream-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        Self(path)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn batch(producer: u64, sequence: u64, count: usize) -> Vec<u8> {
    let value = format!("{producer}/{sequence}");
    let record = Record {
        key: b"n",
        value: Some(value.as_bytes()),
    };
    pack(producer, sequence, &vec![record; count])
}

fn batches(log: &Log) -> Vec<(u64, u64, u64, u64)> {
    let bytes = log.read(0, usize::MAX).unwrap();
    let parse = |bytes: &Vec<u8>| {
        let batch = Batch::parse(bytes).unwrap();
        (batch.first, batch.epoch, batch.producer, batch.sequence)
    };
    bytes.iter().map(parse).collect()
}

#[test]
fn a_cut_log_is_as_if_the_rest_had_never_been_there() {
    let dir = Dir::new("cutting");
    let mut random = Random(5);
    for round in 0..25 {
        let path = dir.0.join(round.to_string());
        let mut log = Log::open(&path, SMALL).unwrap();
        for n in 0..60 {
            let count = random.below(3) as usize + 1;
            log.append(&mut batch(n % 4 + 1, n / 4, count), 1, n / 10 + 1)
                .unwrap();
        }
        log.sync().unwrap();
        let before = batches(&log);
        let keep = random.below(61) as usize;
        let at = before.get(keep).map_or(log.end(), |(first, ..)| *first);
        log.cut(at).unwrap();
        for reopened in [false, true] {
            if reopened {
                drop(log);
                log = Log::open(&path, SMALL).unwrap();
            }
            assert_eq!(batches(&log), before[..keep], "round {round}, cut at {at}");
            assert_eq!(log.end(), at);
            let epoch = before[..keep].last().map_or(0, |(_, epoch, ..)| *epoch);
            assert_eq!(log.known().last_epoch(), epoch);
        }
        // What was cut can be sent again. What wasn't is still known.
        for &(first, epoch, producer, sequence) in &before[keep.saturating_sub(4)..] {
            let offset = log
                .append(&mut batch(producer, sequence, 1), 1, epoch + 9)
                .unwrap();
            assert_eq!(
                offset < at,
                first < at,
                "round {round}: {producer}/{sequence}"
            );
        }
    }
}

/// A broker with one partition, served at its address.
struct Node {
    dir: PathBuf,
    partition: Partition,
    address: String,
}

fn node(dir: &Path, number: u64) -> Node {
    let dir = dir.join(number.to_string());
    let broker = Broker::with_copies(&dir, 1, SMALL, Duration::ZERO, 1).unwrap();
    let mut partition = broker.partitions()[0].clone();
    partition.patience = Duration::from_millis(150);
    partition.wait_for_role(number).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    thread::spawn(move || server::serve(listener, Arc::new(broker)));
    let dir = dir.join("0");
    Node {
        dir,
        partition,
        address,
    }
}

fn info(leader: u64, epoch: u64, version: u64, in_sync: &[u64]) -> PartitionInfo {
    PartitionInfo {
        leader,
        epoch,
        version,
        in_sync: in_sync.to_vec(),
    }
}

fn files(node: &Node) -> Vec<u8> {
    let entries = fs::read_dir(&node.dir).unwrap().map(|e| e.unwrap().path());
    let mut logs: Vec<_> = entries
        .filter(|path| path.extension().is_some_and(|e| e == "log"))
        .collect();
    logs.sort();
    logs.iter()
        .flat_map(|path| fs::read(path).unwrap())
        .collect()
}

fn until(what: &str, mut done: impl FnMut() -> bool) {
    let started = Instant::now();
    while !done() {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "waited too long: {what}"
        );
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn an_old_leader_gives_up_its_own_past() {
    let dir = Dir::new("past");
    let (one, two) = (node(&dir.0, 1), node(&dir.0, 2));
    let first = info(1, 1, 1, &[1, 2]);
    one.partition.obey(1, &first, &one.address).unwrap();
    two.partition.obey(2, &first, &one.address).unwrap();
    for n in 0..10 {
        one.partition.append(batch(7, n, 1)).unwrap();
    }

    // Broker 2 leads now, and broker 1 hasn't heard of it. Both take a batch, and give it the
    // same offset.
    let second = info(2, 2, 2, &[2]);
    two.partition.obey(2, &second, &two.address).unwrap();
    let lost = one.partition.append(batch(8, 0, 1));
    assert!(lost.is_err(), "promised, although nobody follows any more");
    assert_eq!(two.partition.append(batch(9, 0, 2)).unwrap(), 10);
    assert_ne!(files(&one), files(&two));

    // Then it hears of it.
    one.partition.obey(1, &second, &two.address).unwrap();
    until("the logs to be the same", || files(&one) == files(&two));

    // The lost batch can be sent again, and one from before the change is still known.
    assert_eq!(two.partition.append(batch(8, 0, 1)).unwrap(), 12);
    assert_eq!(two.partition.append(batch(7, 9, 1)).unwrap(), 9);
}

#[test]
fn a_copy_joins_only_when_it_has_all_that_was_promised() {
    let dir = Dir::new("join");
    let one = node(&dir.0, 1);
    one.partition
        .obey(1, &info(1, 1, 1, &[1]), &one.address)
        .unwrap();
    for n in 0..10 {
        one.partition.append(batch(7, n, 1)).unwrap();
    }
    // It leads again, in a new epoch, with copy 3 on the list. Copy 3 hasn't said anything yet,
    // so the high mark is at zero. Copy 2 is at 5. That's more than zero, but not enough.
    one.partition
        .obey(1, &info(1, 2, 2, &[1, 3]), &one.address)
        .unwrap();
    let ask = |copy, offset| {
        let _ = one
            .partition
            .copy(copy, 2, offset, 100, Duration::ZERO)
            .unwrap();
    };
    ask(2, 5);
    assert_eq!(one.partition.wish(), None, "copy 2 doesn't have 5 to 9");
    ask(3, 10);
    ask(2, 10);
    assert_eq!(one.partition.wish(), Some((2, 2, vec![1, 2, 3])));
    // From the moment when we ask for it, it counts: the controller may have agreed already.
    let send = || one.partition.append(batch(7, 10, 1));
    assert!(send().is_err(), "nobody else has it");
    ask(3, 11);
    assert!(send().is_err(), "copy 2 doesn't have it");
    ask(2, 11);
    assert_eq!(send().unwrap(), 10);
}

/// Three brokers, and a controller that gives them random leaders. One of them is always cut
/// off, and the old leader goes on taking batches. What was promised must be there at the end.
#[test]
fn what_was_promised_survives_every_change() {
    let dir = Dir::new("promised");
    let nodes: Vec<_> = (1..=3).map(|n| node(&dir.0, n)).collect();
    let mut random = Random(11);
    let mut now = info(1, 1, 1, &[1, 2, 3]);
    let mut promised = BTreeMap::new();
    let tell = |node: usize, now: &PartitionInfo| {
        let leader = &nodes[now.leader as usize - 1].address;
        nodes[node]
            .partition
            .obey(node as u64 + 1, now, leader)
            .unwrap();
    };
    let mut sequence = [0; 3];
    for _ in 0..25 {
        // One of them is cut off, perhaps the leader. The others go on without it.
        let deaf = random.below(3) as usize;
        let list: Vec<_> = (1..=3).filter(|n| *n != deaf as u64 + 1).collect();
        now = info(
            list[random.below(2) as usize],
            now.epoch + 1,
            now.version + 1,
            &list,
        );
        (0..3).filter(|n| *n != deaf).for_each(|n| tell(n, &now));
        // Everyone writes to whom they take for the leader, also to one that isn't any more.
        thread::scope(|scope| {
            let write = |n: usize, count: u64| {
                let (partition, next) = (&nodes[n].partition, sequence[n]);
                scope.spawn(move || {
                    let send = |i| partition.append(batch(n as u64 + 1, next + i, 1));
                    let sent = (0..count).map_while(|i| Some((send(i).ok()?, next + i)));
                    sent.map(|(offset, i)| (offset, (n as u64 + 1, i)))
                        .collect::<Vec<_>>()
                })
            };
            let writers: Vec<_> = (0..3).map(|n| write(n, random.below(8) + 1)).collect();
            for (n, writer) in writers.into_iter().enumerate() {
                let done = writer.join().unwrap();
                sequence[n] += done.len() as u64;
                promised.extend(done);
            }
        });
        // Now it hears of it, and comes back on the list when it has everything.
        tell(deaf, &now);
        until("the copies to be the same", || {
            let leader = files(&nodes[now.leader as usize - 1]);
            nodes.iter().all(|node| files(node) == leader)
        });
        now = info(now.leader, now.epoch, now.version + 1, &[1, 2, 3]);
        (0..3).for_each(|n| tell(n, &now));
    }
    assert!(promised.len() > 60, "{} promised", promised.len());
    let copy = dir.0.join("copy");
    fs::create_dir_all(&copy).unwrap();
    for entry in fs::read_dir(&nodes[1].dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|e| e == "log") {
            fs::copy(&path, copy.join(path.file_name().unwrap())).unwrap();
        }
    }
    let found: BTreeMap<_, _> = batches(&Log::open(&copy, SMALL).unwrap())
        .into_iter()
        .map(|(first, _, producer, sequence)| (first, (producer, sequence)))
        .collect();
    for (offset, batch) in &promised {
        assert_eq!(found.get(offset), Some(batch), "offset {offset}");
    }
}
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test lead
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path stream/Cargo.toml -->

~~~text
test a_copy_joins_only_when_it_has_all_that_was_promised ... ok
test an_old_leader_gives_up_its_own_past ... ok
test what_was_promised_survives_every_change ... ok
test a_cut_log_is_as_if_the_rest_had_never_been_there ... ok
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 8.02s
~~~

The last test has a rule that's worth stealing: one broker is *always* cut off, and it goes on taking batches if it was the leader. In its first version, all brokers heard of every change before anybody wrote. That test passed, and it passed without `align` as well. Two pasts only come up if somebody writes who shouldn't.

### Step 7: The real thing

The harness gets the metadata group. Three peers and three brokers are six processes:

<!-- edit: lab/streams.py -->
~~~python
"""Starts brokers as processes and does bad things to them.

streams.py MODE [PORT]"""

import hashlib
import os
~~~

Replace it with:

~~~python
"""Starts a metadata group and brokers as processes, and does bad things to them.

streams.py MODE [PORT]

Needs METAD and METAD_WAL_WRITER: the paths of the two programs."""

import hashlib
import json
import os
~~~

<!-- edit: lab/streams.py -->
~~~python

BIN = Path("stream/target/release")
~~~

Replace it with:

~~~python

sys.path.insert(0, str(Path(os.environ["BLUEPRINT_ROOT"]) / "2-core/07-distributed-systems-fundamentals/gate"))
from verify import Cluster  # noqa: E402

BIN = Path("stream/target/release")


def until(what, done, seconds=10):
    end = time.monotonic() + seconds
    while not (found := done()):
        assert time.monotonic() < end, f"waited too long for {what}"
        time.sleep(0.02)
    return found
~~~

<!-- edit: lab/streams.py -->
~~~python
        self.process = subprocess.Popen(self.command, stdout=subprocess.PIPE, stderr=log, text=True)
        assert self.process.stdout.readline(), f"broker {self.number} didn't start: see {log.name}"
~~~

Replace it with:

~~~python
        self.process = subprocess.Popen(self.command, stdout=subprocess.PIPE, stderr=log, text=True)
        assert self.process.stdout.readline(), f"broker {self.number}: {Path(log.name).read_text()}"
~~~

<!-- edit: lab/streams.py -->
~~~python
        return hashlib.sha256(b"".join(path.read_bytes() for path in files)).hexdigest()[:16]
~~~

Replace it with:

~~~python
        return hashlib.sha256(b"".join(path.read_bytes() for path in files)).hexdigest()[:16]

    def complaints(self):
        return Path(f"{self.dir}.txt").read_text()
~~~

<!-- edit: lab/streams.py -->
~~~python

def copies(work, port):
    leader = Broker(work, 1, port, "copies=3")
    others = [Broker(work, n, port + n - 1, f"leader={port}") for n in (2, 3)]
    brokers = [leader, *others]
    print(ask(leader, "put", lines=["ada=1", "ben=2", "cat=3"]))
    for broker in brokers:
        print(f"broker {broker.number}: {broker.digest()}")
    same = len({broker.digest() for broker in brokers}) == 1

    print("== broker 3 is frozen")
    others[1].signal(signal.SIGSTOP)
    started = time.monotonic()
    producer, text = logc(leader, "put", lines=["dan=4"])
    producer.stdin.write(text)
    producer.stdin.close()
    time.sleep(2)
    print(f"after 2 s the producer has {'an answer' if producer.poll() is not None else 'no answer'}")
    print(f"a reader sees {len(ask(leader, 'get', '0').splitlines())} records")
    others[1].signal(signal.SIGCONT)
    print(producer.stdout.read().strip(), f"after {time.monotonic() - started:.1f} s")
    print(f"a reader sees {len(ask(leader, 'get', '0').splitlines())} records")

    print("== broker 1 dies, and its disk is lost")
    for broker in brokers:
        broker.kill()
    leader.dir.rename(work / "lost")
    found = subprocess.run([BIN / "dump", others[0].dir / "0"], capture_output=True, text=True).stdout
    print(found.rstrip())
    assert same and "dan = 4" in found
~~~

Replace it with:

~~~python

class Streams:
    """Three brokers, and the metadata group that tells them what to do."""

    def __init__(self, work, port, *options):
        self.metad = Cluster(work, os.environ["METAD"], os.environ["METAD_WAL_WRITER"])
        self.work, self.port, self.options = work, port, options

    def __enter__(self):
        self.metad.__enter__()
        sockets = ",".join(str(self.metad.sock(peer)) for peer in self.metad.ids)
        self.brokers = [
            Broker(self.work, n, self.port + n - 1, f"metad={sockets}", *self.options) for n in (1, 2, 3)
        ]
        until("the first leaders", lambda: self.view()["partitions"])
        return self

    def __exit__(self, *error):
        for broker in self.brokers:
            broker.kill()
        return self.metad.__exit__(None, None, None)

    def view(self):
        """What the metadata group thinks, asked through whichever peer leads it."""
        for peer in self.metad.ids:
            status, body = self.metad.command(peer, "streams", "streams", json.dumps({"kind": "look"}))
            if status == 200:
                return body["streams"]
        return {"partitions": None}

    def show(self, partition=0):
        p = self.view()["partitions"][partition]
        print(f"partition {partition}: leader {p['leader']}, epoch {p['epoch']}, in sync {p['in_sync']}")

    def leader(self, partition=0):
        found = (self.view()["partitions"] or [{"leader": 0}])[partition]["leader"]
        return self.brokers[found - 1] if found else None

    def in_sync(self, *copies, partition=0):
        def done():
            partitions = self.view()["partitions"]
            return partitions and partitions[partition]["in_sync"] == list(copies)

        until(f"{copies} in sync", done)


def dump(broker, partition=0):
    result = subprocess.run([BIN / "dump", broker.dir / str(partition)], capture_output=True, text=True)
    return result.stdout.rstrip()


def leaders(work, port):
    with Streams(work, port) as cluster:
        one, two, three = cluster.brokers
        cluster.show()
        print(ask(one, "put", lines=["ada=1", "ben=2"]))

        print("== broker 1 takes a record, and dies before anyone has copied it")
        for broker in (two, three):
            broker.signal(signal.SIGSTOP)
        time.sleep(0.6)  # Their last questions are still with the leader. Let it answer them.
        producer, text = logc(one, "put", lines=["cat=3"])
        producer.stdin.write(text)
        producer.stdin.close()
        time.sleep(0.3)
        one.kill()
        producer.kill()
        started = time.monotonic()
        for broker in (two, three):
            broker.signal(signal.SIGCONT)
        print(dump(one))
        until("a new leader", lambda: cluster.leader() not in (None, one))
        print(f"after {time.monotonic() - started:.1f} s")
        cluster.show()
        print(ask(cluster.leader(), "put", lines=["dan=4"]))

        print("== broker 1 comes back")
        one.start()
        cluster.in_sync(1, 2, 3)
        cluster.show()
        print("broker 1:", next(line for line in one.complaints().splitlines() if "takes back" in line))
        until("the same files", lambda: len({broker.digest() for broker in cluster.brokers}) == 1)
        one.kill()
        found = dump(one)
        print(found)
        assert "dan = 4" in found and "cat" not in found
~~~

<!-- edit: lab/streams.py -->
~~~python
        try:
            {"copies": copies}[mode](Path(work), port)
        finally:
~~~

Replace it with:

~~~python
        try:
            {"leaders": leaders}[mode](Path(work), port)
        finally:
~~~

~~~bash
go build -o bin/metad ./cmd/metad
cargo build --manifest-path klog/Cargo.toml --bin metad-wal
cargo build --release --bins --manifest-path stream/Cargo.toml
export METAD=$PWD/bin/metad METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal
python3 -B lab/streams.py leaders
~~~

<!-- run: go build -o bin/metad ./cmd/metad && cargo build --quiet --manifest-path klog/Cargo.toml --bin metad-wal && cargo build --quiet --release --bins --manifest-path stream/Cargo.toml && METAD=$PWD/bin/metad METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal python3 -B lab/streams.py leaders | tee /dev/stderr | grep -q "takes back 2 to 2" -->

~~~text
partition 0: leader 1, epoch 1, in sync [1, 2, 3]
offset 0 is safe
offset 1 is safe
== broker 1 takes a record, and dies before anyone has copied it
   offset  records  epoch  sequence   bytes  first record
        0        1      1         0      68  ada = 1
        1        1      1         1      68  ben = 2
        2        1      1         0      68  cat = 3
next offset 3, 1 segments
after 1.5 s
partition 0: leader 2, epoch 2, in sync [2, 3]
offset 2 is safe
== broker 1 comes back
partition 0: leader 2, epoch 2, in sync [1, 2, 3]
broker 1: partition 0: takes back 2 to 2
   offset  records  epoch  sequence   bytes  first record
        0        1      1         0      68  ada = 1
        1        1      1         1      68  ben = 2
        2        1      2         0      68  dan = 4
next offset 3, 1 segments
~~~

`cat` was offset 2 in the old past, and `dan` is offset 2 in the new one. Broker 1 comes back, asks where epoch 1 ended, and takes its own version back. Then its files are the same as everyone else's, and only then is it on the list again.

`cat` is gone. Is that a broken promise?

<details>
<summary>Answer</summary>

No. Its producer never got an answer. If it's still alive, it sends the record again, to the new leader, and then it's there. The lab kills it on purpose.

It could also have gone the other way. In the first version of this lab, `cat` *survived*. Broker 2 was frozen, but its last question was already with the leader, and the answer waited in the network buffer until it woke up. The record was on two disks then, and stayed. Without an answer, both are allowed. The 0.6 seconds in the script are there to let these questions run out.

</details>

## Break it

**Trust the length.** In `follow`, remove the line with `self.align`. A follower then asks for what comes after its last record, as in lesson 01:

~~~text
partition 0: leader 1, epoch 1, in sync [1, 2, 3]
offset 0 is safe
offset 1 is safe
== broker 1 takes a record, and dies before anyone has copied it
   offset  records  epoch  sequence   bytes  first record
        0        1      1         0      68  ada = 1
        1        1      1         1      68  ben = 2
        2        1      1         0      68  cat = 3
next offset 3, 1 segments
after 1.2 s
partition 0: leader 2, epoch 2, in sync [2, 3]
offset 2 is safe
== broker 1 comes back
partition 0: leader 2, epoch 2, in sync [1, 2, 3]
broker 1: ['no news from metad: metad has no leader']
   offset  records  epoch  sequence   bytes  first record
        0        1      1         0      68  ada = 1
        1        1      1         1      68  ben = 2
        2        1      1         0      68  cat = 3
next offset 3, 1 segments
~~~

This is worse than an error. Broker 1 has three records, and the leader has three records. It asks for offset 3, and with that it says "I have everything before 3". The controller puts it on the list. `in sync [1, 2, 3]` is what every dashboard would show. And offset 2 is `cat` on one disk, and `dan` on the others. Whoever reads after the next change of leaders gets another answer than before.

~~~text
test a_copy_joins_only_when_it_has_all_that_was_promised ... ok
test an_old_leader_gives_up_its_own_past ... FAILED
test what_was_promised_survives_every_change ... FAILED
test a_cut_log_is_as_if_the_rest_had_never_been_there ... ok
waited too long: the logs to be the same
waited too long: the copies to be the same
test result: FAILED. 2 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 8.15s
~~~

Kafka had this problem. Up to version 0.11 followers cut at the high mark instead of comparing epochs, and in rare orders of crashes two copies could differ, or lose promised records. KIP-101 describes both cases, and introduced the leader epoch that you've just built.

Put the line back.

## What it can't do yet

- **Clients don't know who leads.** The lab asks the group and passes it on. Lesson 03 changes that.
- **A follower that's behind the start of the log can't catch up.** If retention has deleted what it needs next, it gets an error forever. It would have to throw its log away and begin at the leader's start.
- **Leaders don't move back.** After broker 1 has come back, broker 2 still leads. Kafka gives each partition a preferred leader, and moves it back when it can.
- **Every broker has every partition.** That's right for three brokers and three copies. With ten brokers, the controller would have to choose who gets what.

## Check it

- 37 Rust tests pass, and five in `internal/streams`.
- `lab/streams.py leaders` ends with `dan` at offset 2 on broker 1.
- You can explain why a copy is taken off the list *late* and put on it *early*.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `no news from metad` all the time | Wrong socket paths, or fewer than two peers are running. One line at the start is normal: the group is still electing |
| `KeyError: 'METAD'` | The two exports are missing in this shell |
| `partitions` stays `null` | They're created when all three brokers have sent a beat. One of them isn't running |
| Leaders change all the time | The machine is so busy that beats come late. Close something, or make `Session` longer |
| `the list has changed since version …` in metad's log | That's normal now and then. The leader asks again with the new version |
| A test in `lead` waits too long for the logs to be the same | Look for `takes back` in the output. If it's missing, `align` didn't run, or the epoch in the batches is wrong |

Next: [Let clients find their way](03-let-clients-find-their-way.md).

Read more: KIP-101 on the Apache Kafka wiki, with drawings of both failures, and [Kafka's design page](https://kafka.apache.org/41/design/design/#replication) on in-sync copies and unclean elections.
