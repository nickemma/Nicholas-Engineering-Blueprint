// Command check-triage checks the shape of the owner triage lab's TRIAGE.md:
// at least three numbered entries in the order you'd act on them, each a
// "## N." heading tagged [fix], [mitigate] or [leave]; the first one isn't a
// [leave]; at least one is a [leave]; and every entry has a "Why:" line and an
// "Evidence:" line followed by a code block of the commands you ran. It can't
// judge whether your triage is right; the worked triage is for that.
//
//	check-triage REPO_DIR
//
// It prints one PASS or FAIL line and exits 1 on a FAIL.
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var (
	heading = regexp.MustCompile(`^##\s+(\d+)\.\s`)
	anyH2   = regexp.MustCompile(`^##\s`)
	action  = regexp.MustCompile(`\[(fix|mitigate|leave)\]`)
	fence   = regexp.MustCompile("^\\s*(```|~~~)")
)

type entry struct {
	title    string
	number   int
	action   string
	why      bool
	evidence bool
}

func lead(line string) string {
	return strings.ToLower(strings.TrimLeft(line, "*_ -"))
}

func main() {
	if len(os.Args) != 2 {
		fmt.Println("usage: check-triage REPO_DIR")
		os.Exit(2)
	}
	data, err := os.ReadFile(filepath.Join(os.Args[1], "TRIAGE.md"))
	if err != nil {
		fmt.Println("FAIL  TRIAGE.md: write your triage in TRIAGE.md at the top of your repository, before you fix anything")
		os.Exit(1)
	}
	var found []*entry
	var cur *entry
	var problems []string
	inEvidence, inFence := false, false
	for _, line := range strings.Split(string(data), "\n") {
		if !inFence && anyH2.MatchString(line) {
			title := strings.TrimSpace(strings.TrimPrefix(line, "##"))
			cur = &entry{title: title}
			if m := heading.FindStringSubmatch(line); m != nil {
				cur.number, _ = strconv.Atoi(m[1])
			}
			if m := action.FindStringSubmatch(line); m != nil {
				cur.action = m[1]
			}
			found = append(found, cur)
			inEvidence = false
			continue
		}
		if cur == nil {
			continue
		}
		if fence.MatchString(line) {
			if !inFence && inEvidence {
				cur.evidence = true
			}
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		l := lead(line)
		if strings.HasPrefix(l, "why") && len(strings.TrimSpace(strings.TrimLeft(l[3:], "*_: "))) > 0 {
			cur.why = true
		}
		if strings.HasPrefix(l, "evidence") {
			inEvidence = true
		}
	}

	leaves := 0
	for i, e := range found {
		switch {
		case e.number != i+1:
			problems = append(problems, fmt.Sprintf("%q should start \"## %d.\": number the entries in the order you'd act on them", e.title, i+1))
		case e.action == "":
			problems = append(problems, fmt.Sprintf("%q has no [fix], [mitigate] or [leave]", e.title))
		case !e.why:
			problems = append(problems, fmt.Sprintf("%q has no \"Why:\" line saying why it sits at this place in the order", e.title))
		case !e.evidence:
			problems = append(problems, fmt.Sprintf("%q has no \"Evidence:\" line followed by a code block of the commands you ran", e.title))
		}
		if e.action == "leave" {
			leaves++
		}
	}
	if len(found) > 0 && found[0].action == "leave" {
		problems = append(problems, "the first entry is a [leave]: put what you act on first at the top")
	}
	if len(found) >= 3 && leaves == 0 {
		problems = append(problems, "no entry is a [leave]: say what you're leaving alone on purpose, and why")
	}
	switch {
	case len(found) < 3:
		fmt.Printf("FAIL  TRIAGE.md lists at least 3 entries (it has %d)\n", len(found))
	case len(problems) > 0:
		fmt.Println("FAIL  TRIAGE.md is in order, every entry has an action, a reason and evidence, and one is left alone")
	default:
		fmt.Printf("PASS  TRIAGE.md: %d entries in order (%d left alone on purpose), each with a reason and evidence\n", len(found), leaves)
		return
	}
	for _, p := range problems {
		fmt.Println("      " + p)
	}
	os.Exit(1)
}
