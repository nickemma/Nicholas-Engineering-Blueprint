package main

// The gate copies this file into cmd/door. It uses open, invite and handler, and otherwise only HTTP.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"keys/internal/passkey"
	"keys/internal/passkey/soft"
)

type gatePerson struct {
	t      *testing.T
	at     string
	c      *http.Client
	device *soft.Device
}

func (p gatePerson) post(path string, body any) (int, []byte) {
	p.t.Helper()
	var text bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&text).Encode(body); err != nil {
			p.t.Fatal(err)
		}
	}
	answer, err := p.c.Post(p.at+path, "application/json", &text)
	if err != nil {
		p.t.Fatal(err)
	}
	defer answer.Body.Close()
	said, err := io.ReadAll(answer.Body)
	if err != nil {
		p.t.Fatal(err)
	}
	return answer.StatusCode, said
}

func (p gatePerson) challenge(path string) []byte {
	p.t.Helper()
	status, said := p.post(path, nil)
	var ask struct{ Challenge []byte }
	if err := json.Unmarshal(said, &ask); err != nil || status != 200 {
		p.t.Fatalf("%s: %d %s", path, status, said)
	}
	return ask.Challenge
}

// sign lets a device sign "what", with a challenge that was made for this person.
func (p gatePerson) sign(device *soft.Device, what string) passkey.Login {
	p.t.Helper()
	return device.Login(p.challenge("/approve?what="+url.QueryEscape(what)), p.at)
}

func (p gatePerson) do(path, what string) (int, []byte) {
	p.t.Helper()
	return p.post(path, p.sign(p.device, what))
}

type gateLogin struct{ Address, User, Password string }

func (l gateLogin) connect() (*pgx.Conn, error) {
	c, err := pgx.ParseConfig("postgres://" + l.Address + "?sslmode=disable")
	if err != nil {
		return nil, err
	}
	c.User, c.Password = l.User, l.Password
	return pgx.ConnectConfig(context.Background(), c)
}

func gateReads(c *pgx.Conn) error {
	var n int
	return c.QueryRow(context.Background(), "SELECT count(*) FROM invoices").Scan(&n)
}

func TestGateGlass(t *testing.T) {
	life, err := time.ParseDuration(os.Getenv("GLASS_LIFE"))
	if err != nil {
		t.Fatal("the gate sets GLASS_LIFE: ", err)
	}
	d := open(passkey.Site{ID: "desk.example"})
	server := httptest.NewTLSServer(d.handler())
	defer server.Close()
	d.site.Origin = server.URL
	person := func(name string) gatePerson {
		jar, err := cookiejar.New(nil)
		if err != nil {
			t.Fatal(err)
		}
		p := gatePerson{t, server.URL, &http.Client{Jar: jar, Transport: server.Client().Transport}, soft.New("desk.example")}
		if name != "" {
			if status, said := p.post("/key/finish", p.device.Register(p.challenge("/key/begin?invitation="+d.invite(name)), p.at)); status != 200 {
				t.Fatalf("%s can't come in: %d %s", name, status, said)
			}
		}
		return p
	}
	ada, bob, cyd, stranger := person("ada"), person("bob"), person("cyd"), person("")
	again := person("ada") // Ada's second device, in another browser
	want := func(what string, wanted int, status int, said []byte) {
		t.Helper()
		if status != wanted && !(wanted == 200 && status/100 == 2) {
			t.Errorf("%s: %d, not %d (%s)", what, status, wanted, bytes.TrimSpace(said))
		}
	}
	check := func(what string, wanted int) func(int, []byte) {
		t.Helper()
		return func(status int, said []byte) { t.Helper(); want(what, wanted, status, said) }
	}
	const bill, why = "break the glass: can_bill", "&why=the+invoices+of+December+are+wrong"
	ask := func() string {
		t.Helper()
		status, said := ada.do("/glass?role=can_bill"+why, bill)
		var made struct{ ID string }
		if err := json.Unmarshal(said, &made); err != nil || status != 201 || made.ID == "" {
			t.Fatalf("Ada asks: %d %s, not 201 and an id", status, said)
		}
		return made.ID
	}
	agree := func(id string) {
		t.Helper()
		check("Bob agrees", 200)(bob.do("/glass/approve?id="+id, "approve "+id))
	}
	take := func(id string) (l gateLogin) {
		t.Helper()
		status, said := ada.post("/glass/open?id="+id, nil)
		if err := json.Unmarshal(said, &l); err != nil || status != 200 || l.User == "" || l.Password == "" || l.Address == "" {
			t.Fatalf("Ada opens: %d, and not 200 with address, user and password", status)
		}
		return l
	}

	check("a stranger asks", 401)(stranger.post("/glass?role=can_bill"+why, nil))
	check("no reason", 400)(ada.do("/glass?role=can_bill&why=because", bill))
	check("only spaces for a reason", 400)(ada.do("/glass?role=can_bill&why=++++++++++++++++", bill))
	for _, role := range []string{"postgres", "broker", "", "can_bill,can_work"} {
		check("the role "+role, 400)(ada.do("/glass?role="+role+why, "break the glass: "+role))
	}
	check("only with a cookie", 403)(ada.post("/glass?role=can_bill"+why, nil))
	check("signed for another role", 403)(ada.do("/glass?role=can_bill"+why, "break the glass: can_work"))
	check("Bob's device in Ada's browser", 403)(ada.post("/glass?role=can_bill"+why, ada.sign(bob.device, bill)))

	id, other := ask(), ask()
	check("opened before anybody agreed", 409)(ada.post("/glass/open?id="+id, nil))
	check("Ada agrees with herself", 403)(ada.do("/glass/approve?id="+id, "approve "+id))
	check("Ada agrees with herself, on her other device", 403)(again.do("/glass/approve?id="+id, "approve "+id))
	check("Ada shows Bob's signature", 403)(ada.post("/glass/approve?id="+id, bob.sign(bob.device, "approve "+id)))
	check("Bob hasn't signed", 403)(bob.post("/glass/approve?id="+id, nil))
	check("Bob has signed for another one", 403)(bob.do("/glass/approve?id="+id, "approve "+other))
	check("still not open", 409)(ada.post("/glass/open?id="+id, nil))
	agree(id)
	check("the other one is still closed", 409)(ada.post("/glass/open?id="+other, nil))
	check("Cyd opens it", 403)(cyd.post("/glass/open?id="+id, nil))
	check("Bob opens it", 403)(bob.post("/glass/open?id="+id, nil))

	// Twenty at once: one login, and not two.
	var wg sync.WaitGroup
	var mu sync.Mutex
	var got []gateLogin
	for range 20 {
		wg.Go(func() {
			if status, said := ada.post("/glass/open?id="+id, nil); status == 200 {
				var l gateLogin
				if err := json.Unmarshal(said, &l); err != nil {
					t.Error(err)
				}
				mu.Lock()
				got = append(got, l)
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	if len(got) != 1 {
		t.Fatalf("opened 20 times at once, and got %d logins, not 1", len(got))
	}
	opened := time.Now()
	long, err := got[0].connect()
	if err != nil {
		t.Fatal("the login doesn't work: ", err)
	}
	defer long.Close(context.Background())
	if err := gateReads(long); err != nil {
		t.Fatal("the login can't read invoices: ", err)
	}
	if err := long.QueryRow(context.Background(), "SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole)").Scan(new(int)); err != pgx.ErrNoRows {
		t.Error("the login can do more than the role")
	}

	// Somebody closes one before its time.
	agree(other)
	early := take(other)
	c, err := early.connect()
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(context.Background())
	check("Cyd closes it", 403)(cyd.post("/glass/close?id="+other, nil))
	if err := gateReads(c); err != nil {
		t.Error("Cyd may not close it, and it's closed: ", err)
	}
	check("Bob closes it", 200)(bob.post("/glass/close?id="+other, nil))
	if gateReads(c) == nil {
		t.Error("it's closed, and the open session still reads invoices")
	}
	if c, err := early.connect(); err == nil {
		c.Close(context.Background())
		t.Error("it's closed, and the login still works")
	}
	check("open it once more", 410)(ada.post("/glass/open?id="+other, nil))

	// Two that are left lying around.
	late, never := ask(), ask()
	agree(late)
	asked := time.Now()

	answer, err := bob.c.Get(bob.at + "/glass")
	if err != nil {
		t.Fatal(err)
	}
	list, err := io.ReadAll(answer.Body)
	answer.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	var all []struct{ ID, Who, Role, Why, ApprovedBy string }
	if err := json.Unmarshal(list, &all); err != nil || len(all) != 4 {
		t.Fatalf("the list has %d entries, not 4: %v", len(all), err)
	}
	for _, r := range all {
		if r.ID == id && (r.Who != "ada" || r.Role != "can_bill" || !strings.Contains(r.Why, "December") || r.ApprovedBy != "bob") {
			t.Errorf("the list doesn't say who, what, why, and who agreed: %+v", r)
		}
	}
	if strings.Contains(string(list), got[0].Password) || strings.Contains(string(list), early.Password) {
		t.Error("there's a password in the list")
	}

	// And now nobody does anything.
	time.Sleep(time.Until(opened.Add(life - 700*time.Millisecond)))
	if err := gateReads(long); err != nil {
		t.Error("ended before its time: ", err)
	}
	time.Sleep(time.Until(opened.Add(life + 2500*time.Millisecond)))
	if gateReads(long) == nil {
		t.Error("its time is over, and the open session still reads invoices")
	}
	time.Sleep(time.Until(asked.Add(life + 500*time.Millisecond)))
	check("opened long after it was asked", 410)(ada.post("/glass/open?id="+late, nil))
	check("agreed long after it was asked", 410)(bob.do("/glass/approve?id="+never, "approve "+never))
}
