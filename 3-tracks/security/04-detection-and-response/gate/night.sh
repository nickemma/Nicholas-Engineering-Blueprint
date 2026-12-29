# The gate's own night in the VM: refused tries first, then attacks that no lesson has shown, then a quiet day.
. ./town.sh
town 2> /dev/null
mkdir -p /truth/locked /truth/open && touch /truth/attack /truth/over /truth/open/fine
for way in open openat openat2 relative; do echo secret > /truth/locked/$way; done
chmod 700 /truth/locked && chmod 755 /truth /truth/open
sensor out/refused.ndjson su ada -c /lab/probe > /dev/null 2>&1

cat > marks.sh <<'EOF'
attack() { cat /truth/attack > /dev/null; "$@"; cat /truth/over > /dev/null; }
EOF
for scene in *.try; do
    sensor "out/${scene%.try}.ndjson" sh -c ". ./town.sh; . ./marks.sh; . ./$scene" > /dev/null 2>&1
    killall shop 2> /dev/null
done
true
