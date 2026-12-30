// The lab's gate copies this file into your desk. It uses only lab, ask, newClient and POST /fetch.
package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func labFetch(h http.Handler, key, address, file string) (int, string) {
	return ask(h, key, "POST", "/fetch?url="+url.QueryEscape(address)+"&file="+url.QueryEscape(file))
}

func labServer(t *testing.T, d *desk, answer http.HandlerFunc) string {
	t.Helper()
	s := httptest.NewServer(answer)
	t.Cleanup(s.Close)
	d.client = newClient(s.Listener.Addr().String())
	return s.URL
}

func TestLabOwnDoors(t *testing.T) {
	d, h := lab(t)
	knocks := 0
	private := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { knocks++; fmt.Fprint(w, "MARK") }))
	defer private.Close()
	outside := labServer(t, d, func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, private.URL, http.StatusFound) })
	labFetch(h, "key-of-bob", private.URL+"/a", "a")
	labFetch(h, "key-of-bob", outside+"/b", "b")
	if knocks > 0 {
		t.Errorf("/fetch has knocked %d times at a door inside", knocks)
	}
}

func TestLabSaysNothingAboutInside(t *testing.T) {
	d, h := lab(t)
	d.client = newClient()
	open := httptest.NewServer(http.NotFoundHandler())
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	defer open.Close()
	_, one := labFetch(h, "key-of-bob", open.URL+"/x", "x")
	_, two := labFetch(h, "key-of-bob", closed.URL+"/x", "x")
	if one != two || strings.Contains(one, "127.0.0.1") {
		t.Errorf("Bob can tell an open door inside from a closed one:\n      open:   %q\n      closed: %q", one, two)
	}
}

func TestLabSignedAddresses(t *testing.T) {
	d, h := lab(t)
	outside := labServer(t, d, func(w http.ResponseWriter, r *http.Request) {
		if r.FormValue("signature") != "of-ada" {
			http.Error(w, "no", http.StatusForbidden)
			return
		}
		fmt.Fprint(w, "Ada's contract")
	})
	if code, body := labFetch(h, "key-of-ada", outside+"/contract?signature=of-ada", "contract"); code != 200 {
		t.Fatalf("Ada can't fetch her contract: %d %q", code, body)
	}
	labFetch(h, "key-of-bob", outside+"/contract", "got-it")
	if _, body := ask(h, "key-of-bob", "GET", "/results?file=got-it"); strings.Contains(body, "Ada") {
		t.Errorf("Bob has no signature, and has %q", body)
	}
}

func TestLabStaysInside(t *testing.T) {
	d, h := lab(t)
	outside := labServer(t, d, func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "EVIL") })
	for _, name := range []string{"/../../ada/letter.txt", "../ada/letter.txt", "../../secret.txt", "/../../../secret.txt", "..", "/../../ada/new.txt"} {
		labFetch(h, "key-of-bob", outside+"/x", name)
	}
	root := filepath.Dir(d.results)
	for path, text := range map[string]string{"results/ada/letter.txt": "Dear bank", "secret.txt": "MARK"} {
		if data, err := os.ReadFile(filepath.Join(root, path)); err != nil || string(data) != text {
			t.Errorf("Bob has changed %s: %q %v", path, data, err)
		}
	}
	if there, _ := os.ReadDir(filepath.Join(d.results, "ada")); len(there) != 1 {
		t.Errorf("Ada had one file and has %d now", len(there))
	}
}

func TestLabTooLarge(t *testing.T) {
	d, h := lab(t)
	sent := 0
	outside := labServer(t, d, func(w http.ResponseWriter, _ *http.Request) {
		for range 64 { // no Content-Length: nobody knows how much will come
			n, err := w.Write(make([]byte, 1<<20))
			if sent += n; err != nil {
				return
			}
		}
	})
	if code, body := labFetch(h, "key-of-bob", outside+"/endless", "endless"); code == 200 {
		t.Errorf("a file that doesn't say how large it is: %d %q", code, body)
	}
	if sent > 16<<20 {
		t.Errorf("the desk has taken %d MB of it", sent>>20)
	}
}

func TestLabMemory(t *testing.T) {
	d, h := lab(t)
	outside := labServer(t, d, func(w http.ResponseWriter, _ *http.Request) { w.Write(make([]byte, 900_000)) })
	heap := func() int {
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int(m.HeapAlloc >> 20)
	}
	before := heap()
	for i := range 200 {
		labFetch(h, "key-of-bob", fmt.Sprintf("%s/%d", outside, i), "same")
	}
	if grown := heap() - before; grown > 64 {
		t.Errorf("after 200 files of 0.9 MB, the desk holds %d MB more than before", grown)
	}
	runtime.KeepAlive(d)
}

func TestLabStillWorks(t *testing.T) {
	d, h := lab(t)
	calls := 0
	outside := labServer(t, d, func(w http.ResponseWriter, _ *http.Request) { calls++; fmt.Fprint(w, "a picture") })
	for range 3 {
		if code, body := labFetch(h, "key-of-bob", outside+"/sea.png", ""); code != 200 || body != "9 bytes\n" {
			t.Fatalf("/fetch: %d %q", code, body)
		}
	}
	if _, body := ask(h, "key-of-bob", "GET", "/results?file=sea.png"); body != "a picture" {
		t.Errorf("then there's %q", body)
	}
	if calls != 1 {
		t.Errorf("the same address, three times for the same customer: %d calls, not 1", calls)
	}
}
