#!/usr/bin/env bash
# Checks the help desk: your tests, a customer who must not learn of the agents' notes, and mistakes that your tests have to notice.
# Run it from your lab directory, or pass the directory. It works in copies, with a database of its own. Port 8090 has to be free.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in go.mod go.sum db/limits.sql ops/lab.sh cmd/desk/main.go internal/desk/{desk,list,account}.go internal/web/{web,guard,account,report}.go internal/password/password.go internal/meter/meter.go page/app.js; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
! (exec 3<> /dev/tcp/127.0.0.1/8090) 2> /dev/null || fail "something listens on port 8090. Stop it first"
work=$(mktemp -d) server=
export WORK=$work DESK_LAB=desk-gate-$$
# shellcheck disable=SC2329 # the trap calls it
clean() { [[ -z $server ]] || kill "$server" 2> /dev/null || true; docker rm -f -v "$DESK_LAB" > /dev/null 2>&1 || true; rm -rf -- "$work"; }
trap clean EXIT
copy() { mkdir -p "$work/$1/run" && cp -R cmd db internal ops page go.mod go.sum "$work/$1/"; }
copy own
(cd "$work/own" && bash ops/lab.sh start && bash ops/lab.sh limits) > "$work/lab.txt" 2>&1 || { tail -5 "$work/lab.txt" >&2; fail "ops/lab.sh start and limits don't work with an empty database"; }
# shellcheck disable=SC1091
. "$work/own/.lab.env"

echo "== your help desk"
(cd "$work/own" && go vet ./... && go build -o "$work/desk" ./cmd/desk) > "$work/build.txt" 2>&1 || { tail -20 "$work/build.txt" >&2; fail "it doesn't compile"; }
(cd "$work/own" && go test -timeout 170s -count=1 -v ./...) > "$work/test.txt" 2>&1 || { grep -E '^ *(---|panic|[a-z_]+\.go:)' "$work/test.txt" | grep -v PASS | head -10 | cut -c1-300 >&2; fail "your own tests don't pass"; }
! grep -m3 -e '--- SKIP' "$work/test.txt" >&2 || fail "a test that's skipped has checked nothing"
echo "PASS  $(grep -c -e '^--- PASS' "$work/test.txt") tests"

for who in one two; do echo 'a printer on fire' > "$work/$who"; done
docker exec "$DESK_LAB" psql -q -U postgres -d desk -c "INSERT INTO people (email, name, role) VALUES ('one@desk.test', 'Agent One', 'agent'), ('two@desk.test', 'Agent Two', 'agent')"
for who in one two; do "$work/desk" password $who@desk.test < "$work/$who"; done
# shellcheck disable=SC1091
(. "$work/own/.app.env" && exec "$work/desk") 2> "$work/desk.log" & server=$!
for _ in {1..50}; do ! (exec 3<> /dev/tcp/127.0.0.1/8090) 2> /dev/null || break; sleep 0.1; done
python3 "$gate/visit.py" "$work/desk.log" || fail "something isn't as it should be"
kill "$server"; wait "$server" 2> /dev/null || true; server=
! grep -m1 -F 'a printer on fire' "$work/desk.log" || fail "there's a password in your log"

echo "== mistakes that your tests have to notice"
plant() { # LABEL FILE OLD NEW: OLD has to be there exactly once
    copy "$1"
    python3 - "$work/$1/$2" "$3" "$4" <<'PY' || fail "'$1' needs the lessons' line in $2: $3"
import sys
path, old, new = sys.argv[1:]
text = open(path).read()
if text.count(old) != 1:
    sys.exit(1)
open(path, "w").write(text.replace(old, new))
PY
    echo "$1" >> "$work/plants"
}
# shellcheck disable=SC2016
{
    plant a-session-lasts-forever internal/desk/account.go ' AND s.expires_at > now()' ''
    plant logging-out-only-forgets-the-cookie internal/web/account.go 's.store.Logout(r.Context(), c.Value)' 's.store.Logout(r.Context(), c.Value+"x")'
    plant a-new-password-throws-nobody-out internal/desk/account.go '`DELETE FROM sessions WHERE person_id = $1`' '`DELETE FROM sessions WHERE person_id = -$1`'
    plant an-unknown-address-is-answered-faster internal/password/password.go '	if !known {
' '	if !known {
		return ErrWrong
'
    plant scripts-can-read-the-cookie internal/web/account.go 'HttpOnly: true' 'HttpOnly: false'
    plant another-site-can-act internal/web/web.go 'http.NewCrossOriginProtection().Handler(mux)' 'mux'
    plant a-request-can-be-endless internal/web/web.go 'http.MaxBytesReader(w, r.Body, 64<<10)' 'r.Body'
    plant strangers-read-our-errors internal/web/web.go 'text = "something went wrong"' 'text = err.Error()'
    plant the-browser-keeps-the-answers internal/web/web.go 'h.Set("Cache-Control", "no-store")' 'h.Set("Cache-Control", "private")'
    plant customers-can-take-care-of-tickets internal/desk/desk.go "\`SELECT role = 'agent' FROM people WHERE id = \$1\`" "\`SELECT role <> '' FROM people WHERE id = \$1\`"
    plant pages-lose-a-ticket internal/desk/list.go '`(t.updated_at, t.id) < (`+value(at)+`, `+value(id)+`)`' '`(t.updated_at, 0) < (`+value(at)+`, 0*`+value(id)+`)`'
    plant the-last-one-wins internal/desk/desk.go 'WHERE id = $1 AND version = $2`' 'WHERE id = $1 AND $2::int IS NOT NULL`'
    plant nobody-counts-the-queries internal/meter/meter.go 'c.queries++' ''
    plant a-request-can-take-forever internal/web/report.go '2*time.Second' '2*time.Hour'
    plant everybody-searches-at-once internal/web/web.go 'make(chan struct{}, 1)' 'make(chan struct{}, 100)'
    plant my-tickets-has-no-index db/migrations/009_mine.sql 'CREATE INDEX tickets_of_agent' '-- CREATE INDEX tickets_of_agent'
}
# The last one changes the database that each test gets a copy of. So it runs alone, at the end.
sed -i '$d' "$work/plants"
# shellcheck disable=SC2016
xargs -P 2 -I{} bash -c 'cd "$WORK/{}" && go test -timeout 100s -p 2 -parallel 4 ./... > "$WORK/{}.txt" 2>&1; echo $? > "$WORK/{}.exit"' < "$work/plants"
docker exec "$DESK_LAB" psql -q -U postgres -d desk_empty -c 'DROP INDEX IF EXISTS tickets_of_agent'
code=0; (cd "$work/my-tickets-has-no-index" && go test -timeout 100s -count=1 ./...) > "$work/my-tickets-has-no-index.txt" 2>&1 || code=$?
echo $code > "$work/my-tickets-has-no-index.exit"
echo my-tickets-has-no-index >> "$work/plants"
missed=0
while read -r plant; do
    ! grep -qE '\[(build|setup) failed\]' "$work/$plant.txt" || fail "'$plant' doesn't compile in your code: $(head -4 "$work/$plant.txt")"
    line=$(grep -m1 -oE -e '^ *--- FAIL: [A-Za-z0-9_]+' -e '^panic: test timed out' "$work/$plant.txt" || true)
    if [[ $(< "$work/$plant.exit") != 0 && -n $line ]]; then echo "noticed: ${plant//-/ } (${line#*FAIL: })"; else echo "MISSED:  ${plant//-/ }"; missed=$((missed + 1)); fi
done < "$work/plants"
((missed == 0)) || fail "your tests don't notice $missed of $(wc -l < "$work/plants") mistakes. Write a test for each"
echo "help desk gate: pass"
