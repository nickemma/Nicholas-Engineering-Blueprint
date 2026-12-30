"""Uses a running help desk as customers and agents do, and looks at everything that a customer can see."""
import http.client
import json
import re
import sys

LOG = sys.argv[1]
PASSWORD = "a printer on fire"


class Browser:
    def __init__(self, address=None, name=None):
        self.cookie = ""
        if name:
            self.want(201, "POST", "/api/people", {"email": address, "name": name, "password": PASSWORD})
        if address:
            self.want(201, "POST", "/api/session", {"email": address, "password": PASSWORD})

    def send(self, method, path, body=None, **headers):
        connection = http.client.HTTPConnection("127.0.0.1", 8090, timeout=10)
        headers = {k.replace("_", "-"): v for k, v in headers.items()}
        if self.cookie:
            headers["Cookie"] = self.cookie
        connection.request(method, path, body if body is None else json.dumps(body), headers)
        answer = connection.getresponse()
        text = answer.read().decode()
        self.headers = answer.headers
        if cookie := answer.headers.get("Set-Cookie"):
            self.cookie = cookie.split(";")[0]
        connection.close()
        return answer.status, text

    def want(self, status, method, path, body=None, **headers):
        got, text = self.send(method, path, body, **headers)
        if got != status:
            sys.exit(f"      {method} {path} {json.dumps(body)[:120]}: {got}, not {status}: {text[:200]}")
        return json.loads(text) if text.startswith(("{", "[")) else text


def check(ok, text):
    if not ok:
        sys.exit("      " + text)


ada, bob = Browser("ada@example.test", "Ada"), Browser("bob@example.test", "Bob")
one, two = Browser("one@desk.test"), Browser("two@desk.test")
ID = ada.want(201, "POST", "/api/tickets", {"title": "My printer", "body": "It's on fire."})["id"]
SHORT = ada.want(201, "POST", "/api/tickets", {"title": "My phone", "body": "It rings."})["id"]
for n in range(70):
    (one if n % 7 == 0 else ada).want(201, "POST", f"/api/tickets/{ID}/comments", {"body": f"Message {n}"})
ada.want(201, "POST", "/api/tickets", {"title": "My screen", "body": "It's dark."})


def view(who):
    """All that somebody can see, word for word, by path."""
    seen = {}
    for path in ["/api/tickets", "/api/tickets?state=open", "/api/tickets?state=waiting", "/api/tickets?state=solved", "/api/tickets?mine=1",
                 "/api/tickets?q=zebra", "/api/tickets?q=secret", "/api/tickets?q=printer", "/api/tickets?q=printer+-zebra", "/api/tickets?q=message",
                 f"/api/tickets/{SHORT}"]:
        seen[path] = json.dumps(who.want(200, "GET", path))
    before = None
    while before != 0:
        path = f"/api/tickets/{ID}" + (f"?before={before}" if before else "")
        page = who.want(200, "GET", path)
        seen[path], before = json.dumps(page), page["earlier"]
        check(len(seen) < 40, f"the pages of ticket {ID} don't end")
    return seen


def same(before, what):
    after = view(ada)
    for path in before | after:
        if before.get(path) != after.get(path):
            sys.exit(f"      {what}, and Ada sees a difference in {path}:\n      {str(before.get(path))[-400:]}\n      {str(after.get(path))[-400:]}")


def note(who, ticket, text, status=201, **headers):
    return who.want(status, "POST", f"/api/tickets/{ticket}/comments", {"body": text, "internal": True}, **headers)


state = view(ada)
note(ada, ID, "a zebra", 403)
note(bob, ID, "a zebra", 404)
note(Browser(), ID, "a zebra", 401)
one.want(400, "POST", f"/api/tickets/{ID}/comments", {"body": "a zebra", "internal": "yes"})
same(state, "Nobody has written a note")
print("PASS  only agents write notes")

note(one, SHORT, "a zebra has eaten it")
same(state, "An agent has written one note")
for n in range(120):
    note(one if n % 2 else two, ID, f"zebra {n}, this is a secret")
same(state, "Two agents have written 120 notes")
print("PASS  Ada sees no difference: not in the ticket, not in its pages, not in a list, a count, an order or a search")

found = one.want(200, "GET", "/api/tickets?q=zebra")["tickets"]
check([t["id"] for t in found] == [ID, SHORT] or [t["id"] for t in found] == [SHORT, ID], f"an agent who looks for a note's word finds {found}")
check({t["id"]: t["comments"] for t in found} == {ID: 190, SHORT: 1}, f"for an agent, the notes count, too: {found}")
page = two.want(200, "GET", f"/api/tickets/{ID}")
check([c.get("internal") for c in page["comments"]] == [True] * 50, "agents can't see which comments are notes")
page = two.want(200, "GET", f"/api/tickets/{SHORT}")
check(page["comments"][0]["body"] == "a zebra has eaten it" and page["comments"][0]["author"] == "Agent One", f"an agent can't read the note: {page}")
one.want(201, "POST", f"/api/tickets/{SHORT}/comments", {"body": "Which phone is it?"})
page = two.want(200, "GET", f"/api/tickets/{SHORT}")
check([c.get("internal") for c in page["comments"]] == [True, False] and page["state"] == "waiting", f"an answer isn't a note: {page}")
print("PASS  agents see the notes, and find them")

state = view(ada)
first = note(one, SHORT, "only once", Idempotency_Key="k1")
check(note(one, SHORT, "only once", Idempotency_Key="k1") == first, "the same note with the same key is there twice")
one.want(409, "POST", f"/api/tickets/{SHORT}/comments", {"body": "only once"}, Idempotency_Key="k1")
one.want(409, "POST", f"/api/tickets/{SHORT}/comments", {"body": "only once", "internal": False}, Idempotency_Key="k1")
same(state, "A note was sent again as an answer")
print("PASS  a note that's sent again stays a note")

version = one.want(200, "GET", f"/api/tickets/{SHORT}")["version"]
ada.want(403, "PATCH", f"/api/tickets/{SHORT}", {"version": version, "state": "solved"})
bob.want(404, "GET", f"/api/tickets/{SHORT}")
one.want(200, "PATCH", f"/api/tickets/{SHORT}", {"version": version, "state": "solved"})
two.want(409, "PATCH", f"/api/tickets/{SHORT}", {"version": version, "state": "open"})
status, _ = ada.send("POST", "/api/tickets", {"title": "t", "body": "b"}, Origin="https://evil.test", Sec_Fetch_Site="cross-site")
check(status == 403, f"a page of somebody else can write tickets: {status}")
ada.send("GET", "/")
check("script-src 'self'" in ada.headers.get("Content-Security-Policy", ""), "the page has no policy any more")
print("PASS  what the lessons have built still holds")

for line in open(LOG):
    if m := re.search(r"GET /api/tickets\S* +200 +(\d+) bytes +(\d+) queries", line):
        check(int(m[2]) in (2, 3), f"a page asks the database {m[2]} times: {line.strip()}")
        check(int(m[1]) < 60_000, f"a page has {m[1]} bytes")
print("PASS  every page still asks two or three questions")
