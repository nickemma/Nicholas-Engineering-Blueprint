# The gate's own day in the VM. It signs with a key of its own, and the exceptions end while nobody's there to end them.
# Each line of the output is "what: answer". judge.py knows the right ones.
. ./town.sh
town
desk key ada # only for this VM
cp tries /srv/
echo old > /tmp/old && chown shop /tmp/old
policy() { # $1: version. $2: writes. $3: exceptions
    cat << END > $1.json
{"version": $1, "services": [{"name": "shop", "mode": "refuse", "starts": ["/srv/shop", "/srv/tries", "/bin/sh", "/bin/cat", "/bin/wc"],
  "connects": ["127.0.0.1:5433"], "listens": ["127.0.0.1:8080"], "writes": [$2], "exceptions": [$3]}]}
END
    desk sign ada.secret $1.json > $1.signed
    people policy $1.signed > /dev/null || echo "the desk doesn't take version $1: no"
    people go /dev/null > /dev/null
    wait_for "machine-1 *version $1 " || echo "the agent doesn't take version $1: no"
}
wait_for() { n=0; until people machines | grep -q "$1"; do sleep 0.02; n=$((n + 1)); [ $n -lt 150 ] || return 1; done; }
at() { while [ "$(date +%s)" -lt "$1" ]; do sleep 0.02; done; }
starts() { case $(ask '/report?day=x;id;') in *uid=*) echo "$1: yes" ;; *) echo "$1: no" ;; esac }
writes() { rm -f "$2"; in_shop /bin/sh -c "echo x > $2" 2> /dev/null; if [ -s "$2" ]; then echo "$1: yes"; else echo "$1: no"; fi; }
connects() { if in_shop /srv/tries knock "$2"; then echo "$1: yes"; else echo "$1: no"; fi; }

open_desk
start_agent machine-1
now=$(date +%s)
policy 1 '"/srv/backup/"' '{"until": '$((now + 5))', "starts": ["/bin/id"], "connects": ["127.0.0.1:4444"], "writes": ["/srv/orders/"]}'
open_shop
starts "a program, before the end"
connects "a connection, before the end" 127.0.0.1:4444
writes "a place, before the end" /srv/orders/x
kill -9 $agent; kill $desk # from now on, only the kernel is there
starts "the program, and the agent is dead"
at $((now + 6))
starts "the program, after the end"
connects "the connection, after the end" 127.0.0.1:4444
writes "the place, after the end" /srv/orders/x
writes "what's always allowed" /srv/backup/x
open_desk; start_agent machine-1; wait_for 'machine-1 *version 1 '
sleep 0.3
starts "the program, when the agent is back"

now=$(date +%s)
policy 2 '"/srv/"' '{"until": '$((now + 2))', "starts": ["/bin/cat"], "writes": ["/srv/backup/", "/tmp/"]}'
writes "a place inside of an allowed one, before the end" /srv/backup/x
at $((now + 3))
writes "the place inside of an allowed one, after the end" /srv/backup/x
writes "the place that was only an exception" /tmp/x
echo "a program that's always allowed, after its exception: $([ "$(ask '/report?day=2026-12-28')" = 40 ] && echo yes || echo no)"

now=$(date +%s)
policy 3 '"/srv/backup/"' '{"until": '$((now - 100))', "starts": ["/bin/id"]}'
starts "an exception that was over before it came"

now=$(date +%s)
policy 4 '"/srv/backup/"' '{"until": '$((now + 6))', "starts": ["/bin/id"]}, {"until": '$((now + 2))', "starts": ["/bin/id"]}'
kill -9 $agent; start_agent machine-1; wait_for 'machine-1 *version 4 '
at $((now + 3))
starts "two ends for the same, between them, with a new agent"
at $((now + 7))
starts "two ends for the same, after both"

policy 5 '"/srv/backup/"' ''
starts "a policy without any exception"
sleep 0.5
echo "the desk has heard of it: $(people wishes | grep -q 'refused  shop  starts /bin/id' && echo yes || echo no)"
