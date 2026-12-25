#!/usr/bin/env bash
# Vector and hybrid search gate. Run from the learner workspace, or pass it.
set -euo pipefail

gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
work=$(mktemp -d)
kills=
trap 'if [ -n "$kills" ]; then kill "$kills" 2>/dev/null || true; fi; rm -rf "$work"' EXIT
fail() { echo "gate: $*" >&2; exit 1; }

echo "== corpus (Python)"
python3 -B -m unittest discover -s corpus

echo "== vsearch (Rust)"
cargo fmt --manifest-path vsearch/Cargo.toml --check
cargo clippy --locked --quiet --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings
cargo test --locked --quiet --manifest-path vsearch/Cargo.toml --lib
cargo build --locked --quiet --release --manifest-path vsearch/Cargo.toml
target=$(cargo metadata --manifest-path vsearch/Cargo.toml --locked --no-deps --format-version 1 |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])')
vs="$target/release/vs"

echo "== every search, on a made-up collection"
data="$work/data"
python3 -B "$gate/collection.py" corpus "$data"
"$vs" build "$data" 16 100 | sed "s|$work/||"
graph="$data/m16-ef100.graph"

"$vs" curve "$data" "$graph" | tee "$work/curve"
awk '$1 == 320 && $2 >= 0.95 { ok = 1 } END { exit !ok }' "$work/curve" ||
    fail "recall@10 at ef 320 is under 0.95"

for half in even odd; do
    "$vs" judge "$data" "$graph" "$half" | tee "$work/judge"
    # Half the questions can be answered only by words, the others only by meaning.
    awk '$1 == "meaning" { m = $4 } $1 == "words" { w = $4 } $1 == "both" { b = $4 }
        END { exit !(m > 0 && w > 0 && m < 0.6 && w < 0.6 && b > 0.95) }' "$work/judge" ||
        fail "fusion doesn't find what each search finds alone"
done

"$vs" filter "$data" "$graph" | tee "$work/filter"
awk '/walk or exact/ { n++; if ($4 < 10 || $5 < 0.85) bad = 1 } END { exit !(n == 7 && !bad) }' \
    "$work/filter" || fail "a filtered search came back short or inaccurate"

"$vs" load "$data" "$work/store"
"$vs" live "$data" "$work/store" | tee "$work/live"
awk '/^segments/ { last = NF - 1 } END { exit last != 2 }' "$work/live" ||
    fail "the merge should leave one sealed segment and the active one"

# Runs beside the controls: nothing below is timed.
"$target/release/crash" "$work/crash" 100 >"$work/kills" 2>&1 &
kills=$!

# Each negative control copies the sources, makes one change, and requires a
# named check to fail with a named message.
change() { # file old new
    rm -rf "$work/copy"
    mkdir "$work/copy"
    cp -R vsearch/Cargo.toml vsearch/Cargo.lock vsearch/src "$work/copy/"
    python3 - "$work/copy/src/$1" "$2" "$3" <<'PY'
import sys
path, old, new = sys.argv[1:]
code = open(path).read()
if code.count(old) != 1:
    sys.exit(f"gate: expected the lesson's code in {path}: {old!r}")
open(path, "w").write(code.replace(old, new, 1))
PY
}
expect_fail() { # label message command...
    local label=$1 message=$2; shift 2
    if "$@" >"$work/out" 2>&1; then
        cat "$work/out" >&2
        fail "the $label control passed; it must fail"
    fi
    if ! grep -qF -- "$message" "$work/out"; then
        cat "$work/out" >&2
        fail "the $label control failed without: $message"
    fi
    echo "negative control: $label -> $message"
}
copy() { CARGO_TARGET_DIR="$work/target" cargo "$1" --offline --locked --quiet --manifest-path "$work/copy/Cargo.toml" "${@:2}"; }

echo "== negative controls"
change hnsw.rs 'dot(row, vectors.row(c.id as usize)) < candidate.score)' \
    'dot(row, vectors.row(c.id as usize)) < f32::INFINITY)'
expect_fail "nearest links only" "every node can be reached" copy test --lib finds_almost

change hnsw.rs 'if next()? != vectors.checksum() {' 'if next()? == 0 {'
expect_fail "graph of other vectors" "a_saved_graph_gives" copy test --lib a_saved_graph

change bytes.rs '(x * scale).round() as i8' '(x * scale) as i8'
expect_fail "bytes cut, not rounded" "gap " copy test --lib a_byte_score

change words.rs 'let long = self.lengths[post as usize] as f32 / average;' \
    'let long = average / average;'
expect_fail "post length ignored" "Hit {" copy test --lib agrees_with_bm25

change words.rs 'let rarity = rarity(stats.posts, *with);' \
    'let rarity = rarity(self.len() as u64, u64::from(self.posts_with(word)) + 0 * with);'
expect_fail "rarity per segment" "splitting_the_posts" copy test --lib splitting

change judge.rs '+= 1.0 / (SOFTEN + 1.0 + place as f32);' '+= hit.score + 0.0 * (SOFTEN + place as f32);'
expect_fail "raw scores added up" "a tie: lower id first" copy test --lib agreement

change filter.rs 'let budget = allowed.len() / 3;' 'let budget = usize::MAX / 2;'
expect_fail "walk without a budget" "every_tenant_gets" copy test --lib every_tenant

change store.rs '(length - 1.0).abs() < 1e-3' '!length.is_nan()'
expect_fail "any vector accepted" "x 20" copy test --lib vectors_that

change store.rs 'Some(place) if from.contains(&place.0) => *place = (segment.number, row),
                    _ => segment.remove(row),' '_ => {
                        let id = segment.rows[row as usize].id;
                        state.places.insert(id, (segment.number, row));
                    }'
expect_fail "merged copy trusted" "a_change_made_during" copy test --lib a_change_made

change store.rs '            manifest.save(&self.dir)?;
            writer.manifest = manifest;' '            for &number in &from {
                fs::rename(log_path(&self.dir, number), self.dir.join("gone"))?;
            }
            manifest.save(&self.dir)?;
            for &number in &from {
                File::create(log_path(&self.dir, number))?;
            }
            writer.manifest = manifest;'
expect_fail "old files removed first" "No such file" copy run --bin crash -- "$work/broken" 1000

echo "== kills"
if ! wait "$kills"; then
    cat "$work/kills" >&2
    fail "the store lost or invented something"
fi
kills=
cat "$work/kills"
if grep -qE "(finished before the kill|left unfinished): 0 times" "$work/kills"; then
    fail "no merge finished, or none was interrupted, so this run proved little"
fi

echo "search gate: pass"
