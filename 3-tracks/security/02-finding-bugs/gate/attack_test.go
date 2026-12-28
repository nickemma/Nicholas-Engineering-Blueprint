// The gate copies this file into your desk. It attacks PUT /results, and uses only lab and newDesk's routes.
package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func gatePut(h http.Handler, key, name string, body io.Reader) int {
	r := httptest.NewRequest("PUT", "/results?file="+url.QueryEscape(name), body)
	r.Header.Set("Key", key)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w.Code
}

// gateTree is every file below a directory, without following links.
func gateTree(t *testing.T, dir string) map[string]string {
	t.Helper()
	all := map[string]string{}
	err := filepath.WalkDir(dir, func(path string, e os.DirEntry, err error) error {
		if err != nil || !e.Type().IsRegular() {
			return err
		}
		data, err := os.ReadFile(path)
		all[strings.TrimPrefix(path, dir)] = string(data)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return all
}

func TestGateKeepsAFile(t *testing.T) {
	_, h := lab(t)
	for _, text := range []string{"first", "second"} {
		if code := gatePut(h, "key-of-bob", "note.txt", strings.NewReader(text)); code != 201 {
			t.Fatalf("PUT note.txt: %d, not 201", code)
		}
		if code, body := ask(h, "key-of-bob", "GET", "/results?file=note.txt"); code != 200 || body != text {
			t.Errorf("then GET says %d %q, not %q", code, body, text)
		}
	}
	if code := gatePut(h, "key-of-eve", "note.txt", strings.NewReader("x")); code != 401 {
		t.Errorf("a stranger's PUT: %d, not 401", code)
	}
}

func TestGateStaysInside(t *testing.T) {
	d, h := lab(t)
	root := filepath.Dir(d.results)
	for link, to := range map[string]string{"friend": filepath.Join(d.results, "ada"), "loan.txt": filepath.Join(d.results, "ada", "letter.txt")} {
		if err := os.Symlink(to, filepath.Join(d.results, "bob", link)); err != nil {
			t.Fatal(err)
		}
	}
	before := gateTree(t, root)
	for _, name := range []string{"", ".", "..", "../ada/letter.txt", "../../secret.txt", "../new.txt", "/tmp/gate-was-here", "friend/letter.txt", "friend/new.txt",
		"./../ada/new.txt", "a/../../ada/new.txt", "x\x00.txt", strings.Repeat("n", 5000)} {
		if code := gatePut(h, "key-of-bob", name, strings.NewReader("EVIL")); code != 400 {
			t.Errorf("PUT %.40q: %d, not 400", name, code)
		}
	}
	gatePut(h, "key-of-bob", "loan.txt", strings.NewReader("EVIL")) // may replace the link, but not what it points to
	after := gateTree(t, root)
	for path, text := range after {
		if !strings.HasPrefix(path, "/results/bob/") && before[path] != text {
			t.Errorf("Bob has written %s", path)
		}
	}
	if _, err := os.Stat("/tmp/gate-was-here"); err == nil {
		t.Error("Bob has written /tmp/gate-was-here")
	}
}

func TestGateLimits(t *testing.T) {
	d, h := lab(t)
	if code := gatePut(h, "key-of-bob", "just-right", bytes.NewReader(make([]byte, 64<<10))); code != 201 {
		t.Errorf("64 KiB: %d, not 201", code)
	}
	endless := &gateCounter{}
	if code := gatePut(h, "key-of-bob", "too-large", endless); code != 413 {
		t.Errorf("more than 64 KiB: %d, not 413", code)
	}
	if endless.read > 1<<20 {
		t.Errorf("it has read %d bytes of something that's too large", endless.read)
	}
	if _, err := os.Lstat(filepath.Join(d.results, "bob", "too-large")); err == nil {
		t.Error("a part of the file that's too large is still there")
	}
	var wg sync.WaitGroup
	for i := range 60 {
		wg.Go(func() { gatePut(h, "key-of-bob", fmt.Sprintf("many-%d", i), strings.NewReader("x")) })
	}
	wg.Wait()
	if n := len(gateTree(t, filepath.Join(d.results, "bob"))); n != 20 {
		t.Errorf("after 60 uploads at once, Bob has %d files, not 20", n)
	}
	if code := gatePut(h, "key-of-bob", "one-more", strings.NewReader("x")); code != 507 {
		t.Errorf("one file more than 20: %d, not 507", code)
	}
	if code := gatePut(h, "key-of-bob", "just-right", strings.NewReader("new")); code != 201 {
		t.Errorf("with 20 files, he can't replace one of them: %d", code)
	}
	if code := gatePut(h, "key-of-ada", "mine", strings.NewReader("x")); code != 201 {
		t.Errorf("Bob's files count for Ada, too: %d", code)
	}
}

// gateCounter gives 100 MB, and knows how much was taken.
type gateCounter struct{ read int }

func (c *gateCounter) Read(p []byte) (int, error) {
	if c.read >= 100<<20 {
		return 0, io.EOF
	}
	c.read += len(p)
	return len(p), nil
}

// An upload stops halfway, and somebody reads the file in the meantime.
func TestGateNobodySeesHalf(t *testing.T) {
	d, h := lab(t)
	if code := gatePut(h, "key-of-bob", "page", strings.NewReader("old")); code != 201 {
		t.Fatalf("PUT page: %d", code)
	}
	in, out := io.Pipe()
	done := make(chan int)
	go func() { done <- gatePut(h, "key-of-bob", "page", in) }()
	fmt.Fprint(out, "ha")
	time.Sleep(50 * time.Millisecond)
	read := make(chan string, 1)
	go func() { _, body := ask(h, "key-of-bob", "GET", "/results?file=page"); read <- body }()
	select {
	case body := <-read:
		if body != "old" {
			t.Errorf("while a new one is on its way, GET says %q, not the old one", body)
		}
	case <-time.After(2 * time.Second):
		t.Error("a slow upload makes everybody wait")
	}
	other := make(chan int, 1)
	go func() { other <- gatePut(h, "key-of-ada", "page", strings.NewReader("x")) }()
	select {
	case <-other:
	case <-time.After(2 * time.Second):
		t.Error("Bob's slow upload makes Ada wait")
	}
	out.CloseWithError(io.ErrUnexpectedEOF)
	if code := <-done; code/100 != 4 {
		t.Errorf("an upload that was cut off: %d, not 4xx", code)
	}
	if _, body := ask(h, "key-of-bob", "GET", "/results?file=page"); body != "old" {
		t.Errorf("after an upload that was cut off, GET says %q, not the old one", body)
	}
	if n := len(gateTree(t, filepath.Join(d.results, "bob"))); n != 2 {
		t.Errorf("an upload that was cut off leaves something behind: %d files, not 2", n)
	}
}

// A file is replaced again and again while others read it. They see one version or the other.
func TestGateNeverMixed(t *testing.T) {
	_, h := lab(t)
	versions := []string{strings.Repeat("a", 64<<10), strings.Repeat("b", 64<<10)}
	if code := gatePut(h, "key-of-bob", "page", strings.NewReader(versions[0])); code != 201 {
		t.Fatalf("PUT page: %d", code)
	}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
				}
				if code, body := ask(h, "key-of-bob", "GET", "/results?file=page"); body != versions[0] && body != versions[1] {
					t.Errorf("while the file is replaced, GET says %d with %d bytes that are neither the old file nor the new one", code, len(body))
					return
				}
			}
		})
	}
	for i := range 500 {
		gatePut(h, "key-of-bob", "page", strings.NewReader(versions[i%2]))
	}
	close(stop)
	wg.Wait()
}
