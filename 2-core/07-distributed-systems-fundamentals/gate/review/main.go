// Command review is the core 07 review lab's driver. It talks to your Rust
// writer, metad-wal, over the same pipe protocol as internal/wal: replay
// records out, then length-prefixed packets in, each acknowledged with one
// byte. It never runs metad itself, so every crash point is exact.
//
//	review -writer PATH -work DIR
//
// It prints one line per check and exits 1 if any fails.
package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

var failed bool

// scratch is the gate's own directory, cut from paths in messages.
var scratch string

func pass(format string, args ...any) { fmt.Printf("PASS  "+format+"\n", args...) }
func fail(format string, args ...any) {
	failed = true
	fmt.Printf("FAIL  "+format+"\n", args...)
}
func detail(format string, args ...any) { fmt.Printf("      "+format+"\n", args...) }

// ---------------------------------------------------------------- the state metad saves

type hard struct{ Term, Vote uint64 }

type entry struct {
	Term    uint64
	Command struct{ Op, Key, Value string }
}

type batch struct {
	Hard    *hard   `json:",omitempty"`
	From    int     `json:",omitempty"`
	Entries []entry `json:",omitempty"`
}

type record struct {
	Version int
	Batch   batch
}

type state struct {
	Hard    hard
	Entries []entry
}

// apply folds one batch into the state, with the checks metad's
// Stable.Apply makes. A batch that doesn't fit is an error.
func (s *state) apply(b batch) error {
	h := s.Hard
	if b.Hard != nil {
		h = *b.Hard
		if h.Term == 0 || h.Term < s.Hard.Term {
			return fmt.Errorf("term %d after term %d", h.Term, s.Hard.Term)
		}
	}
	if (b.From == 0) != (len(b.Entries) == 0) || b.From < 0 || b.From-1 > len(s.Entries) {
		return fmt.Errorf("a suffix from index %d on a log of %d entries", b.From, len(s.Entries))
	}
	if b.From != 0 {
		s.Entries = append(s.Entries[:b.From-1], b.Entries...)
	}
	s.Hard = h
	return nil
}

func (s state) String() string {
	return fmt.Sprintf("term %d, vote %d, %d entries", s.Hard.Term, s.Hard.Vote, len(s.Entries))
}

func (s state) equal(o state) bool {
	a, _ := json.Marshal(s)
	b, _ := json.Marshal(o)
	return bytes.Equal(a, b)
}

// batchFor is the n-th save: term n, a vote, and entry n.
func batchFor(n int) batch {
	e := entry{Term: uint64(n)}
	e.Command.Op, e.Command.Key = "set", fmt.Sprintf("key-%03d", n)
	e.Command.Value = fmt.Sprintf("value-%03d-%s", n, strings.Repeat("abcdefgh", 6))
	return batch{Hard: &hard{Term: uint64(n), Vote: 1}, From: n, Entries: []entry{e}}
}

func stateAfter(n int) state {
	var s state
	for i := 1; i <= n; i++ {
		_ = s.apply(batchFor(i))
	}
	return s
}

func batchPacket(n int) []byte {
	raw, _ := json.Marshal(record{Version: 1, Batch: batchFor(n)})
	return raw
}

// snapshotPacket is what internal/wal's snapshot sends: 'S', then the
// whole state as one batch.
func snapshotPacket(s state) []byte {
	h := s.Hard
	b := batch{Hard: &h, From: 1, Entries: s.Entries}
	raw, _ := json.Marshal(record{Version: 1, Batch: b})
	return append([]byte{'S'}, raw...)
}

// ---------------------------------------------------------------- the writer process

type writer struct {
	cmd    *exec.Cmd
	in     io.WriteCloser
	out    *bufio.Reader
	stderr *bytes.Buffer
}

// errRefused wraps the reason a writer stopped before the end of its
// replay: it refused the files it found.
var errRefused = errors.New("refused to start")

// start runs the writer (under prefix, such as strace, if given) on path
// and reads its replay. It returns the folded state. The error wraps
// errRefused if the writer exits before the end of the replay; otherwise
// it says why the replayed records don't fold into a state.
func start(prefix []string, bin, path string) (*writer, state, error) {
	args := append(append([]string{}, prefix...), bin, path)
	cmd := exec.Command(args[0], args[1:]...)
	in, _ := cmd.StdinPipe()
	outPipe, _ := cmd.StdoutPipe()
	stderr := &bytes.Buffer{}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return nil, state{}, err
	}
	w := &writer{cmd: cmd, in: in, out: bufio.NewReader(outPipe), stderr: stderr}
	var records [][]byte
	done := make(chan error, 1)
	go func() {
		for {
			var size uint32
			if err := binary.Read(w.out, binary.LittleEndian, &size); err != nil {
				done <- errRefused
				return
			}
			if size == 0 {
				var recovered uint64
				if binary.Read(w.out, binary.LittleEndian, &recovered) != nil {
					done <- errRefused
					return
				}
				done <- nil
				return
			}
			raw := make([]byte, size)
			if _, err := io.ReadFull(w.out, raw); err != nil {
				done <- errRefused
				return
			}
			records = append(records, raw)
		}
	}()
	select {
	case err := <-done:
		if err != nil {
			w.stop()
			if last := lastLine(stderr.String()); last != "" {
				err = fmt.Errorf("%w: %s", err, last)
			}
			return nil, state{}, err
		}
	case <-time.After(10 * time.Second):
		w.stop()
		return nil, state{}, errors.New("replay took longer than 10 s")
	}
	var s state
	for _, raw := range records {
		var r record
		if err := json.Unmarshal(raw, &r); err != nil {
			return w, s, fmt.Errorf("replayed a record that isn't a batch: %.60q", raw)
		}
		if err := s.apply(r.Batch); err != nil {
			return w, s, fmt.Errorf("replayed records that don't add up to a state: %v", err)
		}
	}
	return w, s, nil
}

// send writes one packet and waits for its acknowledgment.
func (w *writer) send(packet []byte) error {
	var size [4]byte
	binary.LittleEndian.PutUint32(size[:], uint32(len(packet)))
	if _, err := w.in.Write(append(size[:], packet...)); err != nil {
		return err
	}
	ack, err := w.out.ReadByte()
	if err != nil {
		return errors.New("no acknowledgment: the writer exited")
	}
	if ack != 1 {
		return fmt.Errorf("acknowledgment %d, not 1", ack)
	}
	return nil
}

// close ends the writer the way internal/wal does, by closing its input,
// and returns its exit error.
func (w *writer) close() error {
	w.in.Close()
	return w.cmd.Wait()
}

func (w *writer) stop() {
	w.in.Close()
	_ = w.cmd.Process.Kill()
	_ = w.cmd.Wait()
}

// restart runs the writer on path with no strace and returns what it
// replayed, or why it refused.
func restart(bin, path string) (state, error) {
	w, s, err := start(nil, bin, path)
	if w != nil {
		if cerr := w.close(); cerr != nil && err == nil {
			err = fmt.Errorf("exited with %v after replaying", cerr)
		}
	}
	return s, err
}

func copyDir(from, to string) {
	_ = os.RemoveAll(to)
	_ = os.MkdirAll(to, 0o755)
	entries, _ := os.ReadDir(from)
	for _, e := range entries {
		data, _ := os.ReadFile(filepath.Join(from, e.Name()))
		_ = os.WriteFile(filepath.Join(to, e.Name()), data, 0o644)
	}
}

func listing(dir string) string {
	entries, _ := os.ReadDir(dir)
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return strings.Join(names, ", ")
}

func must(err error, what string) {
	if err != nil {
		fmt.Printf("the gate couldn't %s: %v\n", what, err)
		os.Exit(1)
	}
}

// ---------------------------------------------------------------- strace

// A line of `strace -f -yy` output, such as
// 12 fsync(3</tmp/x/peer.klog.snap.tmp>) = 0
type call struct {
	name, args string
	result     string
}

var line = regexp.MustCompile(`^(?:\d+ +)?([a-z0-9_]+)\((.*)\) += (.*)$`)

func readTrace(path string) []call {
	data, err := os.ReadFile(path)
	must(err, "read the strace output")
	var calls []call
	for _, l := range strings.Split(string(data), "\n") {
		if m := line.FindStringSubmatch(l); m != nil {
			calls = append(calls, call{m[1], m[2], m[3]})
		}
	}
	return calls
}

var fdPath = regexp.MustCompile(`^\d+<([^>]*)>`)

// firstFD is the path of the call's first argument, a file descriptor.
func (c call) firstFD() string {
	if m := fdPath.FindStringSubmatch(c.args); m != nil {
		return m[1]
	}
	return ""
}

var quoted = regexp.MustCompile(`"([^"]*)"`)

// paths lists the quoted path arguments, made absolute against dir.
func (c call) paths(dir string) []string {
	var out []string
	for _, m := range quoted.FindAllStringSubmatch(c.args, -1) {
		p := m[1]
		if !filepath.IsAbs(p) {
			p = filepath.Join(dir, p)
		}
		out = append(out, filepath.Clean(p))
	}
	return out
}

var injectable = map[string]bool{
	"openat": true, "write": true, "pwrite64": true, "close": true, "fsync": true, "fdatasync": true,
	"ftruncate": true, "rename": true, "renameat": true, "renameat2": true, "unlink": true, "unlinkat": true,
}

func describe(c call) string {
	args := regexp.MustCompile(regexp.QuoteMeta(scratch)+`/[^/"<>]+/`).ReplaceAllString(c.args, "")
	if len(args) > 90 {
		args = args[:90] + "..."
	}
	return fmt.Sprintf("%s(%s)", c.name, args)
}

// ---------------------------------------------------------------- the checks

func main() {
	bin := flag.String("writer", "", "your metad-wal binary")
	work := flag.String("work", "", "an empty scratch directory")
	flag.Parse()
	if *bin == "" || *work == "" {
		fmt.Println("usage: review -writer PATH -work DIR")
		os.Exit(2)
	}
	abs, err := filepath.Abs(*work)
	must(err, "find the scratch directory")
	abs, err = filepath.EvalSymlinks(abs)
	must(err, "find the scratch directory")
	*work = abs
	scratch = abs
	if _, err := exec.LookPath("strace"); err != nil {
		fmt.Println("The gate needs strace (Core 06, lesson 05): sudo apt install strace")
		os.Exit(1)
	}

	// Setup: 120 saves, a snapshot, then 30 more saves, so the log holds
	// records written after a snapshot.
	base := filepath.Join(*work, "base")
	must(os.MkdirAll(base, 0o755), "make a directory")
	logPath := filepath.Join(base, "peer.klog")
	w, _, err := start(nil, *bin, logPath)
	must(err, "start your writer")
	for n := 1; n <= 120; n++ {
		must(w.send(batchPacket(n)), "save a batch")
	}
	must(w.send(snapshotPacket(stateAfter(120))), "take the first snapshot")
	for n := 121; n <= 150; n++ {
		must(w.send(batchPacket(n)), "save a batch")
	}
	must(w.close(), "stop your writer")
	want := stateAfter(150)
	if got, err := restart(*bin, logPath); err != nil || !got.equal(want) {
		fail("a snapshot and the saves after it replay as the state they add up to")
		if err != nil {
			detail("restart: %v", err)
		} else {
			detail("replayed %v, want %v", got, want)
		}
		os.Exit(1)
	}
	pass("120 saves, a snapshot and 30 more saves replay as %v", want)
	snapName := ""
	for _, name := range strings.Split(listing(base), ", ") {
		if name != "peer.klog" {
			snapName = name
		}
	}
	oldSnap, _ := os.ReadFile(filepath.Join(base, snapName))

	// Trace one full snapshot, to list its system calls in order.
	traced := filepath.Join(*work, "traced")
	copyDir(base, traced)
	tracePath := filepath.Join(*work, "trace.txt")
	set := "trace=read,write,pwrite64,openat,close,fsync,fdatasync,ftruncate,rename,renameat,renameat2,unlink,unlinkat"
	w, _, err = start([]string{"strace", "-f", "-yy", "-qq", "-o", tracePath, "-e", set}, *bin, filepath.Join(traced, "peer.klog"))
	must(err, "start your writer under strace")
	must(w.send(snapshotPacket(want)), "take a snapshot under strace")
	must(w.close(), "stop your writer under strace")
	calls := readTrace(tracePath)
	// The snapshot's calls run from the read of its packet to the
	// acknowledgment, a one-byte write to standard output.
	from, to := -1, -1
	for i, c := range calls {
		if from < 0 && c.name == "read" && strings.HasPrefix(c.args, "0") && c.result != "0" {
			from = i
		}
		if from >= 0 && c.name == "write" && strings.HasPrefix(c.args, "1") && strings.HasSuffix(c.args, ", 1") {
			to = i
			break
		}
	}
	if from < 0 || to < 0 {
		fmt.Println("the gate couldn't find the snapshot in the strace output")
		os.Exit(1)
	}
	snapshotCalls := calls[from+1 : to]

	// 1. A crash before any one of those calls loses nothing.
	count := map[string]int{}
	for _, c := range calls[:from+1] {
		count[c.name]++
	}
	type crash struct {
		at   call
		when int
	}
	var crashes []crash
	for _, c := range snapshotCalls {
		count[c.name]++
		if injectable[c.name] {
			crashes = append(crashes, crash{c, count[c.name]})
		}
	}
	var lost []string
	for i, cr := range crashes {
		dir := filepath.Join(*work, fmt.Sprintf("crash-%02d", i))
		copyDir(base, dir)
		inject := fmt.Sprintf("inject=%s:signal=SIGKILL:when=%d", cr.at.name, cr.when)
		w, _, err := start([]string{"strace", "-f", "-qq", "-o", "/dev/null", "-e", "trace=" + cr.at.name, "-e", inject}, *bin, filepath.Join(dir, "peer.klog"))
		if err == nil {
			if err := w.send(snapshotPacket(want)); err == nil {
				w.stop()
				continue // it finished before the crash point: nothing to check
			}
			w.stop()
		}
		got, err := restart(*bin, filepath.Join(dir, "peer.klog"))
		switch {
		case errors.Is(err, errRefused):
			lost = append(lost, fmt.Sprintf("killed before %s: the restart %v; files: %s",
				describe(cr.at), err, listing(dir)))
		case err != nil:
			lost = append(lost, fmt.Sprintf("killed before %s: the writer %v; files: %s",
				describe(cr.at), err, listing(dir)))
		case !got.equal(want):
			lost = append(lost, fmt.Sprintf("killed before %s: the restart replayed %v; files: %s",
				describe(cr.at), got, listing(dir)))
		}
	}
	if len(lost) == 0 {
		pass("killed before each of the snapshot's %d file system calls, the writer restarted with the full state every time", len(crashes))
	} else {
		fail("a crash at any point of a snapshot loses nothing")
		detail("%d of %d crash points lost state; every restart should replay %v:", len(lost), len(crashes), want)
		for _, l := range lost {
			detail("%s", l)
		}
	}

	// 2. What a crash can't show: the order of syncs that a power cut needs.
	snapPath := filepath.Join(traced, snapName)
	dir := traced
	order := durabilityOrder(snapshotCalls, snapPath, filepath.Join(traced, "peer.klog"), dir)
	if len(order) == 0 {
		pass("the new snapshot is synced before it's renamed into place, and the directory after, before the log is emptied")
	} else {
		fail("the snapshot's syncs are in the order a power cut needs")
		for _, o := range order {
			detail("%s", o)
		}
	}

	// 3. A damaged snapshot is refused, wherever the damage is.
	good, _ := os.ReadFile(snapPath)
	var accepted []string
	for _, at := range damagePoints(good) {
		dir := filepath.Join(*work, fmt.Sprintf("damage-%d", at.offset))
		copyDir(traced, dir)
		bad := bytes.Clone(good)
		bad[at.offset] ^= 1
		must(os.WriteFile(filepath.Join(dir, snapName), bad, 0o644), "write a damaged copy")
		got, err := restart(*bin, filepath.Join(dir, "peer.klog"))
		if !errors.Is(err, errRefused) {
			how := "the same state"
			switch {
			case err != nil:
				how = "records that don't add up (" + err.Error() + ")"
			case !got.equal(want):
				how = "a different state: " + firstDifference(got, want)
			}
			accepted = append(accepted, fmt.Sprintf("byte %d of %d (%s) flipped: accepted, and replayed %s", at.offset, len(good), at.what, how))
		}
	}
	if len(accepted) == 0 {
		pass("a snapshot with one flipped bit was refused, at each of %d places from its header to its last byte", len(damagePoints(good)))
	} else {
		fail("a damaged snapshot is refused, wherever the damage is")
		for _, a := range accepted {
			detail("%s", a)
		}
	}

	// 4. The state a power cut can leave when the rename never reached the
	// disk: the previous snapshot, with a log that was emptied after it.
	cut := filepath.Join(*work, "power-cut")
	copyDir(base, cut)
	w, _, err = start(nil, *bin, filepath.Join(cut, "peer.klog"))
	must(err, "start your writer")
	must(w.send(snapshotPacket(want)), "take a snapshot")
	// Five elections: a new term and vote each, and no entries.
	for n := 151; n <= 155; n++ {
		raw, _ := json.Marshal(record{Version: 1, Batch: batch{Hard: &hard{Term: uint64(n), Vote: 2}}})
		must(w.send(raw), "save a batch")
	}
	must(w.close(), "stop your writer")
	must(os.WriteFile(filepath.Join(cut, snapName), oldSnap, 0o644), "put back the previous snapshot")
	got, err := restart(*bin, filepath.Join(cut, "peer.klog"))
	switch {
	case errors.Is(err, errRefused):
		pass("the previous snapshot with a log emptied after the next one is refused (%v)", err)
	case err != nil:
		fail("a log newer than its snapshot is refused")
		detail("the previous snapshot with the log written after the next one: accepted, and replayed records that don't add up (%v)", err)
	default:
		fail("a log newer than its snapshot is refused")
		detail("the previous snapshot with the log written after the next one: accepted, and replayed %v, as if nothing were missing. Saves 121 to 150 are in neither file.", got)
	}

	if failed {
		os.Exit(1)
	}
}

func lastLine(text string) string {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	return strings.TrimSpace(lines[len(lines)-1])
}

// durabilityOrder checks the snapshot's calls against what a power cut
// needs, and returns what's wrong.
func durabilityOrder(calls []call, snap, log, dir string) []string {
	var problems []string
	renameAt := -1
	var source string
	for i, c := range calls {
		if strings.HasPrefix(c.name, "rename") {
			if p := c.paths(dir); len(p) == 2 && p[1] == snap {
				renameAt, source = i, p[0]
			}
		}
		if strings.HasPrefix(c.name, "unlink") && renameAt < 0 {
			if p := c.paths(dir); len(p) == 1 && p[0] == snap {
				problems = append(problems, fmt.Sprintf("the old snapshot is removed before the new one is renamed into place (%s): a crash between the two leaves no snapshot", describe(c)))
			}
		}
	}
	if renameAt < 0 {
		return append(problems, "no rename onto "+filepath.Base(snap)+": a crash while it's written leaves half a snapshot")
	}
	lastWrite, synced := -1, false
	for i, c := range calls[:renameAt] {
		if c.firstFD() != source {
			continue
		}
		switch c.name {
		case "write", "pwrite64":
			lastWrite, synced = i, false
		case "fsync", "fdatasync":
			if i > lastWrite {
				synced = true
			}
		}
	}
	if !synced {
		problems = append(problems, fmt.Sprintf("%s isn't synced after its last write and before the rename: after a power cut the new name can point at missing data", filepath.Base(source)))
	}
	dirSynced := false
	for _, c := range calls[renameAt+1:] {
		if (c.name == "fsync" || c.name == "fdatasync") && c.firstFD() == dir {
			dirSynced = true
			break
		}
		changesLog := (c.name == "ftruncate" || c.name == "write" || c.name == "pwrite64") && c.firstFD() == log
		if changesLog {
			problems = append(problems, fmt.Sprintf("the log is changed (%s) before the directory is synced: after a power cut the rename can be lost while the emptied log survives", describe(c)))
			return problems
		}
	}
	if !dirSynced {
		problems = append(problems, "the directory isn't synced after the rename: after a power cut the old snapshot can come back")
	}
	return problems
}

type spot struct {
	offset int
	what   string
}

// damagePoints are places to flip a bit: the first 20 bytes one at a time
// where they hold numbers, the start of the data, and letters inside JSON
// strings near the middle and the end, where a flip leaves valid JSON.
func damagePoints(b []byte) []spot {
	pts := []spot{{4, "epoch"}, {12, "length"}, {16, "checksum"}, {20, "first data byte"}}
	letter := func(from int) int {
		for i := from; i < len(b)-1; i++ {
			if b[i] >= 'a' && b[i] <= 'h' && b[i-1] >= 'a' && b[i-1] <= 'h' {
				return i
			}
		}
		return -1
	}
	if i := letter(len(b) / 2); i > 0 {
		pts = append(pts, spot{i, "a letter in a value, mid-file"})
	}
	if i := letter(len(b) - 120); i > 0 {
		pts = append(pts, spot{i, "a letter in a value, near the end"})
	}
	sort.Slice(pts, func(i, j int) bool { return pts[i].offset < pts[j].offset })
	return pts
}

func firstDifference(got, want state) string {
	if got.Hard != want.Hard || len(got.Entries) != len(want.Entries) {
		return got.String()
	}
	for i := range got.Entries {
		if got.Entries[i] != want.Entries[i] {
			return fmt.Sprintf("entry %d's value %s instead of %s", i+1, strconv.Quote(got.Entries[i].Command.Value), strconv.Quote(want.Entries[i].Command.Value))
		}
	}
	return got.String()
}
