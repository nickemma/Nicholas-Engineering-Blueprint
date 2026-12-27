// Command check-review checks the shape of a review lab's REVIEW.md: at
// least three findings, each a "## " heading with a severity and a
// file:line in the reviewed code, and each with a reproduction in a code
// block under a line starting "Reproduce". It can't judge whether the
// findings are right; each lab's worked review is for that.
//
//	check-review MODULE_DIR
//
// It prints one PASS or FAIL line and exits 1 on a FAIL. Every review lab's
// gate runs it first.
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	heading  = regexp.MustCompile(`^##\s`)
	severity = regexp.MustCompile(`\[(blocking|nit)\]`)
	location = regexp.MustCompile(`([\w./-]+\.(?:go|rs|py|c|h|cpp|cu|cuh|toml|sh|proto|sql|yaml)):(\d+)`)
	fence    = regexp.MustCompile("^\\s*(```|~~~)")
)

type finding struct {
	title     string
	sev, loc  string
	missing   string
	reproduce bool
}

func main() {
	if len(os.Args) != 2 {
		fmt.Println("usage: check-review MODULE_DIR")
		os.Exit(2)
	}
	dir := os.Args[1]
	data, err := os.ReadFile(filepath.Join(dir, "REVIEW.md"))
	if err != nil {
		fmt.Println("FAIL  REVIEW.md: write your review in REVIEW.md at the top of your module, before you fix anything")
		os.Exit(1)
	}
	var found []*finding
	var cur *finding
	inRepro, inFence := false, false
	for _, line := range strings.Split(string(data), "\n") {
		if !inFence && heading.MatchString(line) {
			cur = &finding{title: strings.TrimSpace(strings.TrimPrefix(line, "##"))}
			if m := severity.FindStringSubmatch(line); m != nil {
				cur.sev = m[1]
			}
			if m := location.FindStringSubmatch(line); m != nil {
				cur.loc = m[0]
				if _, err := os.Stat(filepath.Join(dir, m[1])); err != nil {
					cur.missing = m[1]
				}
			}
			found = append(found, cur)
			inRepro = false
			continue
		}
		if cur == nil {
			continue
		}
		if fence.MatchString(line) {
			if !inFence && inRepro {
				cur.reproduce = true
			}
			inFence = !inFence
			continue
		}
		if !inFence && strings.HasPrefix(strings.ToLower(strings.TrimLeft(line, "*_ ")), "reproduc") {
			inRepro = true
		}
	}

	var problems []string
	blocking, nits := 0, 0
	for _, f := range found {
		switch {
		case f.sev == "":
			problems = append(problems, fmt.Sprintf("%q has no [blocking] or [nit]", f.title))
		case f.loc == "":
			problems = append(problems, fmt.Sprintf("%q names no file:line from the change", f.title))
		case f.missing != "":
			problems = append(problems, fmt.Sprintf("%q points at %s, which isn't in your module", f.title, f.missing))
		case !f.reproduce:
			problems = append(problems, fmt.Sprintf("%q has no \"Reproduce:\" line followed by a code block", f.title))
		}
		switch f.sev {
		case "blocking":
			blocking++
		case "nit":
			nits++
		}
	}
	switch {
	case len(found) < 3:
		fmt.Printf("FAIL  REVIEW.md lists at least 3 findings (it has %d)\n", len(found))
	case len(problems) > 0:
		fmt.Println("FAIL  every finding in REVIEW.md has a severity, a location and a reproduction")
	default:
		fmt.Printf("PASS  REVIEW.md: %d findings (%d blocking, %d nit), each with a location and a reproduction\n", len(found), blocking, nits)
		return
	}
	for _, p := range problems {
		fmt.Println("      " + p)
	}
	os.Exit(1)
}
