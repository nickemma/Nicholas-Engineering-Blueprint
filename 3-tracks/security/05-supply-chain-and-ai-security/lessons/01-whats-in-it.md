# 01 What's in it?

## The problem

Friday evening. The news says that there's a hole in a library that "everybody uses". Your boss asks: *do we use it? Where? Is it dangerous for us?* In many companies, the answer takes two weeks.

There's a second problem, and it's the opposite one. A tool tells you about 300 known holes in your programs. You can't fix 300. Most of them don't concern you at all, but which ones? If you treat all of them as urgent, none of them is.

## The mental model

- **A program has a list of ingredients.** Its name is SBOM, "software bill of materials". It's only useful if it's right, and if you have it *before* Friday evening.
- **There are three questions, and each one is smaller than the one before:** is the library in it? Is it a version with the hole? Is the broken function in the program at all?
- **"It doesn't concern us" is a claim.** It's true today. Somebody has to notice when it stops being true.
- **A list only knows what it's told.** What somebody has copied by hand is in no list.

## The pattern

Take the list from the build, and put it into the program. Compare it with the known holes. For each hit, ask whether the function is there. Write down why you don't update, in a form that a program can check each time.

## Build it

### Step 1. The list

`Cargo.lock` knows each library, its exact version, and a hash. That's nearly an SBOM already. It only needs a form that other tools understand:

<!-- file: inventory.py -->
~~~python
"""inventory.py FILE [COPIED]: what's in a program? FILE is a Cargo.lock, or the program itself. Prints a CycloneDX list (an SBOM)."""
import json
import re
import sys
import tomllib
from pathlib import Path


def lock(path: Path) -> str:
    """The text of the Cargo.lock: the file itself, or what the program carries inside."""
    data = path.read_bytes()
    if inside := re.search(rb"\nINGREDIENTS<<\n(.*?)\n>>INGREDIENTS\n", data, re.S):
        return inside[1].decode()
    if data[:4] == b"\x7fELF":
        sys.exit(f"{path} doesn't say what's in it")
    return data.decode()


def inventory(path: Path, copied: Path | None = None) -> dict:
    parts = []
    for p in tomllib.loads(lock(path))["package"]:
        part = {"type": "library", "name": p["name"], "version": p["version"], "purl": f"pkg:cargo/{p['name']}@{p['version']}"}
        if "checksum" in p:
            part["hashes"] = [{"alg": "SHA-256", "content": p["checksum"]}]
        elif "source" not in p:
            part["type"] = "application"  # our own
        parts.append(part)
    if copied:  # what somebody has copied by hand is in no lock file
        parts += [{"type": "file", "name": c["file"], "description": c["from"]} for c in json.loads(copied.read_text())]
    return {"bomFormat": "CycloneDX", "specVersion": "1.6", "components": parts}


if __name__ == "__main__":
    print(json.dumps(inventory(*map(Path, sys.argv[1:])), indent=2))
~~~

There are two ways to ask it. You can give it the lock file. Or you can give it the *program*: a file that you've found on a server, without its source. That's what `INGREDIENTS` is for.

<!-- run: python3 inventory.py app/Cargo.lock > /tmp/from-lock.json && strip -o /tmp/found-on-a-server app/target/release/labels && python3 inventory.py /tmp/found-on-a-server > sbom.json && cmp /tmp/from-lock.json sbom.json && grep -c purl sbom.json && sed -n '/"library"/,/}/p' sbom.json | head -9 -->

~~~bash
python3 inventory.py app/Cargo.lock > /tmp/from-lock.json
strip -o /tmp/found-on-a-server app/target/release/labels
python3 inventory.py /tmp/found-on-a-server > sbom.json
cmp /tmp/from-lock.json sbom.json && grep -c purl sbom.json
sed -n '/"library"/,/}/p' sbom.json | head -9
~~~

~~~text
$ python3 inventory.py app/Cargo.lock > /tmp/from-lock.json
$ strip -o /tmp/found-on-a-server app/target/release/labels
$ python3 inventory.py /tmp/found-on-a-server > sbom.json
$ cmp /tmp/from-lock.json sbom.json && grep -c purl sbom.json
4
$ sed -n '/"library"/,/}/p' sbom.json | head -9
      "type": "library",
      "name": "pretty",
      "version": "1.0.0",
      "purl": "pkg:cargo/pretty@1.0.0",
      "hashes": [
        {
          "alg": "SHA-256",
          "content": "6aa3a2082ab28925d99e04c993b81b58f39b7074e669c21f4cf2795ecaacc433"
        }
~~~

### Step 2. Known holes

Known holes are published in a common format, OSV. Here are two for our world:

<!-- file: advisories/LAB-2026-001.json -->
~~~json
{
  "id": "LAB-2026-001",
  "summary": "slug: a text that ends with % stops the program",
  "affected": [{
    "package": {"ecosystem": "crates.io", "name": "slug"},
    "ranges": [{"type": "SEMVER", "events": [{"introduced": "0.9.0"}, {"fixed": "1.0.1"}]}],
    "ecosystem_specific": {"affects": {"functions": ["slug::unescape"]}}
  }]
}
~~~

<!-- file: advisories/LAB-2026-002.json -->
~~~json
{
  "id": "LAB-2026-002",
  "summary": "when: wrong dates before 1970",
  "affected": [{
    "package": {"ecosystem": "crates.io", "name": "when"},
    "ranges": [{"type": "SEMVER", "events": [{"introduced": "0"}, {"fixed": "0.2.4"}]}],
    "ecosystem_specific": {"affects": {"functions": ["when::date"]}}
  }]
}
~~~

<!-- file: known.py -->
~~~python
"""known.py SBOM PROGRAM: which known holes concern us? PROGRAM is a build without optimisation, so that each function is still there."""
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).parent


def number(version: str) -> tuple[int, ...]:
    return tuple(int(n) for n in (version.split("-")[0].split(".") + ["0", "0"])[:3])


def concerned(version: str, ranges: list[dict]) -> bool:
    """Is this version in one of the ranges? The events of a range are in order: introduced, fixed, introduced, ..."""
    for r in ranges:
        inside = False
        for event in r["events"]:
            if "introduced" in event and number(version) >= number(event["introduced"]):
                inside = True
            if "fixed" in event and number(version) >= number(event["fixed"]):
                inside = False
        if inside:
            return True
    return False


def functions(program: Path) -> set[str]:
    """The names of all functions in the program. The linker throws away what nobody calls."""
    names = subprocess.run(["nm", "-C", program], capture_output=True, text=True, check=True).stdout
    return {re.sub(r"::h[0-9a-f]{16}$|\[[0-9a-f]+\]", "", line.split(maxsplit=2)[2]) for line in names.splitlines() if len(line.split(maxsplit=2)) == 3}


def main(sbom: Path, program: Path) -> int:
    versions = {c["name"]: c["version"] for c in json.loads(sbom.read_text())["components"] if c["type"] == "library"}
    excuses = json.loads((HERE / "excuses.json").read_text()) if (HERE / "excuses.json").exists() else {}
    there, wrong = functions(program), 0
    for file in sorted(HERE.glob("advisories/*.json")):
        advisory = json.loads(file.read_text())
        for hit in advisory["affected"]:
            name, holes = hit["package"]["name"], hit["ecosystem_specific"]["affects"]["functions"]
            if name not in versions or not concerned(versions[name], hit["ranges"]):
                continue
            reached = [f for f in holes if f in there]
            excuse = excuses.get(advisory["id"])
            if reached:
                verdict = f"FIX IT   {reached[0]} is in our program" + (f", and our excuse says: {excuse!r}" if excuse else "")
            elif not excuse:
                verdict = "DECIDE   the function isn't in our program. Update, or write down why that's enough"
            else:
                verdict = f"excused  {excuse}"
            wrong += not verdict.startswith("excused")
            print(f"{advisory['id']}  {name} {versions[name]}  {verdict}\n              {advisory['summary']}")
    return wrong


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1]), Path(sys.argv[2])) > 0)
~~~

`nm` lists the functions of a program. The linker throws away what nobody calls, so what's left can be reached from `main`, at least on paper. That's a good first answer to the third question.

<!-- run: (cd app && cargo build -q) && { python3 known.py sbom.json app/target/debug/labels || echo "exit $?"; } -->

~~~bash
(cd app && cargo build -q)
python3 known.py sbom.json app/target/debug/labels || echo "exit $?"
~~~

~~~text
$ (cd app && cargo build -q)
$ python3 known.py sbom.json app/target/debug/labels || echo "exit $?"
LAB-2026-001  slug 1.0.0  DECIDE   the function isn't in our program. Update, or write down why that's enough
              slug: a text that ends with % stops the program
exit 1
~~~

Two holes in libraries that you use. One is in a version that you don't have, so it isn't even mentioned. The other one is in your version, but the function isn't in your program. You may decide. Updating is nearly always the better answer. But say it's Friday, and you write an excuse:

<!-- file: excuses.json -->
~~~json
{
  "LAB-2026-001": "We never call slug::unescape. Ada, 2026-12-28"
}
~~~

<!-- run: python3 known.py sbom.json app/target/debug/labels -->

~~~bash
python3 known.py sbom.json app/target/debug/labels
~~~

~~~text
$ python3 known.py sbom.json app/target/debug/labels
LAB-2026-001  slug 1.0.0  excused  We never call slug::unescape. Ada, 2026-12-28
              slug: a text that ends with % stops the program
~~~

### Step 3. What the list doesn't know

Look at `barcode.rs` once more. It was copied from a forum. If there's a hole in it, no advisory will ever mention it, and it's in no list. So write down at least that it's there:

<!-- file: app/copied.json -->
~~~json
[
  {"file": "src/barcode.rs", "from": "an answer in a forum, before 2024. The author isn't known"}
]
~~~

<!-- run: python3 inventory.py app/target/release/labels app/copied.json > sbom.json && grep -A2 '"file"' sbom.json -->

~~~bash
python3 inventory.py app/target/release/labels app/copied.json > sbom.json
grep -A2 '"file"' sbom.json
~~~

~~~text
$ python3 inventory.py app/target/release/labels app/copied.json > sbom.json
$ grep -A2 '"file"' sbom.json
      "type": "file",
      "name": "src/barcode.rs",
      "description": "an answer in a forum, before 2024. The author isn't known"
~~~

## Break it

**First, the excuse.** Three weeks later, the shop sends its titles with `%20` instead of spaces. A colleague adds two lines. They've never heard of your excuse:

<!-- edit: app/Cargo.toml -->
~~~toml
pretty = "1"
~~~
~~~toml
pretty = "1"
slug = "1"
~~~

<!-- edit: app/src/main.rs -->
~~~rust
    let [title, to] = &args[..] else { return eprintln!("labels TITLE TO") };
~~~
~~~rust
    let [title, to] = &args[..] else { return eprintln!("labels TITLE TO") };
    let title = &slug::unescape(title); // the shop sends "One%20Lamp" now
~~~

<!-- run: cd app && cargo build -q && cargo build -q --release && cd .. && app/target/release/labels "One%20Lamp" Bob | sed -n 3p && app/target/release/labels "100%" Bob 2>&1 | grep panicked && python3 inventory.py app/target/release/labels app/copied.json > sbom.json && { python3 known.py sbom.json app/target/debug/labels || echo "exit $?"; } -->

~~~bash
cd app && cargo build -q && cargo build -q --release && cd ..
app/target/release/labels "One%20Lamp" Bob | sed -n 3p
app/target/release/labels "100%" Bob 2>&1 | grep panicked
python3 inventory.py app/target/release/labels app/copied.json > sbom.json
python3 known.py sbom.json app/target/debug/labels || echo "exit $?"
~~~

~~~text
$ cd app && cargo build -q && cargo build -q --release && cd ..
$ app/target/release/labels "One%20Lamp" Bob | sed -n 3p
| Parcel: one-lamp                         |
$ app/target/release/labels "100%" Bob 2>&1 | grep panicked
thread 'main' (3411823) panicked at /home/ada/ship-lab/app/../world/slug-1.0.0/src/lib.rs:15:28:
$ python3 inventory.py app/target/release/labels app/copied.json > sbom.json
$ python3 known.py sbom.json app/target/debug/labels || echo "exit $?"
LAB-2026-001  slug 1.0.0  FIX IT   slug::unescape is in our program, and our excuse says: 'We never call slug::unescape. Ada, 2026-12-28'
              slug: a text that ends with % stops the program
exit 1
~~~

A customer can now stop the program with a single `%`. And because the excuse is checked at each build, you hear about it on the same day. An excuse in a spreadsheet would still say "we never call it".

There's a version without the hole. The world brings it:

<!-- file: world/slug-1.0.1/Cargo.toml -->
~~~toml
[package]
name = "slug"
version = "1.0.1"
edition = "2024"
~~~

<!-- file: world/slug-1.0.1/src/lib.rs -->
~~~rust
//! slug: names that fit into an address.

/// "One Lamp" becomes "one-lamp".
pub fn slug(text: &str) -> String {
    let words: Vec<String> = text.split_whitespace().map(|w| w.chars().filter(|c| c.is_alphanumeric()).collect()).collect();
    words.join("-").to_lowercase()
}

/// "one%20lamp" becomes "one lamp".
pub fn unescape(text: &str) -> String {
    let (mut out, bytes, mut i) = (Vec::new(), text.as_bytes(), 0);
    while i < bytes.len() {
        let digit = |at: usize| bytes.get(at).and_then(|&b| (b as char).to_digit(16));
        if let (b'%', Some(high), Some(low)) = (bytes[i], digit(i + 1), digit(i + 2)) {
            out.push((high * 16 + low) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
~~~

<!-- run: python3 world.py && rm excuses.json && cd app && cargo update -q -p slug && cargo build -q && cargo build -q --release && cd .. && app/target/release/labels "100%" Bob | sed -n 3p && python3 inventory.py app/target/release/labels app/copied.json > sbom.json && python3 known.py sbom.json app/target/debug/labels && echo "nothing to do" -->

~~~bash
python3 world.py && rm excuses.json
cd app && cargo update -q -p slug && cargo build -q && cargo build -q --release && cd ..
app/target/release/labels "100%" Bob | sed -n 3p
python3 inventory.py app/target/release/labels app/copied.json > sbom.json
python3 known.py sbom.json app/target/debug/labels && echo "nothing to do"
~~~

~~~text
$ python3 world.py && rm excuses.json
$ cd app && cargo update -q -p slug && cargo build -q && cargo build -q --release && cd ..
$ app/target/release/labels "100%" Bob | sed -n 3p
| Parcel: 100                      |
$ python3 inventory.py app/target/release/labels app/copied.json > sbom.json
$ python3 known.py sbom.json app/target/debug/labels && echo "nothing to do"
nothing to do
~~~

**Second, your own tool.** Why does it want a build *without* optimisation? Ask both builds about a function that certainly runs each time:

<!-- run: for build in debug release; do echo "$build: $(nm -C app/target/$build/labels | grep -c 'barcode::bars$')"; done -->

~~~bash
for build in debug release; do echo "$build: $(nm -C app/target/$build/labels | grep -c 'barcode::bars$')"; done
~~~

~~~text
$ for build in debug release; do echo "$build: $(nm -C app/target/$build/labels | grep -c 'barcode::bars$')"; done
debug: 1
release: 0
~~~

In the release build, the compiler has put `bars` into `main`. Its code is there, its name is gone. If you'd asked this build about a broken function, it might have said "not in our program" about something that runs each time. **A tool that says "all is well" has to be tested with something that isn't well.**

And even the debug build only says what's there. It doesn't say whether a stranger can get to it, and with which input. That's why the verdict is "decide", and not "ignore".

## Check it

1. Why does the program carry its list inside? You could keep the lists in a database.
2. An advisory has no list of functions. What should `known.py` do then?
3. You have 300 hits. In which order do you go through them?

<details><summary>Answers</summary>

1. Do both. But a database knows what was *built*, and not which file somebody copied to a server two years ago. The file itself can still tell you. It isn't proof, though: whoever can change the program can change its list. That comes in lesson 04.
2. Count it as if the function were there. "We don't know" must never look like "no". (Ours would stop with a `KeyError`. That's loud, at least. Make it better.)
3. First what can be reached *and* gets input from strangers. Then what's already being used in attacks: there are public lists of that, like CISA's *Known Exploited Vulnerabilities*. Then the rest that can be reached. For what isn't in the program, an update once a month will do.

</details>

**Explain it:** Which three questions make 300 hits into a handful? Why does an excuse have to be checked again and again? What's in your program that no list knows?

**Read.** The [OSV format](https://ossf.github.io/osv-schema/). Look up a library that you use on [osv.dev](https://osv.dev), and answer the three questions for one of your own programs. For Go, `govulncheck` does the third one by itself, and it follows the calls. How is that better than `nm`?
