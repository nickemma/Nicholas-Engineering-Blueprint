# 00 Before you start

You've written maybe one percent of the code in your program. The rest comes from people whom you've never met. It runs with the same rights as your own. And the machine that puts it all together holds the keys to production.

Attackers have noticed. Why break into a thousand companies, if you can break into one small library that all of them use? In this module you'll find out what's in your program, watch a library turn bad, build a cage for it, and make sure that what runs in production is what you've written. The last two lessons do the same for the newest kind of guest: AI models, their tools, and an agent that reads what strangers write.

You need Rust from [Rust for systems](../../../../2-core/05-rust-for-systems/README.md), some Python, Docker, and [Detection and response](../../04-detection-and-response/README.md). You need no machine learning.

**[The rules](../../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too.** All bad code in this module is written by you, does nothing but leave a harmless trace, and talks to nobody except a listener on `127.0.0.1`.

## A world of your own

You won't use the real crates.io in this lab. You'd need a network, and somebody's bad library would be a bad thing to download. So you make your own: a directory `world/`, in which each directory is one version of one library.

~~~bash
mkdir ~/ship-lab && cd ~/ship-lab
~~~

<!-- run: git init -q && git config user.name Ada && git config user.email ada@example.com # only for this lab -->

~~~bash
git init -q
git config user.name Ada && git config user.email ada@example.com # only for this lab
~~~

<!-- file: .gitignore -->
~~~text
target/
out/
__pycache__/
.cargo-checksum.json
sbom.json
~~~

<!-- file: world/slug-1.0.0/Cargo.toml -->
~~~toml
[package]
name = "slug"
version = "1.0.0"
edition = "2024"
~~~

<!-- file: world/slug-1.0.0/src/lib.rs -->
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
        if bytes[i] == b'%' {
            let digit = |b: u8| (b as char).to_digit(16).unwrap_or(0) as u8;
            out.push(digit(bytes[i + 1]) * 16 + digit(bytes[i + 2])); // and if the text ends here?
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
~~~

<!-- file: world/pretty-1.0.0/Cargo.toml -->
~~~toml
[package]
name = "pretty"
version = "1.0.0"
edition = "2024"

[dependencies]
slug = "1"
~~~

<!-- file: world/pretty-1.0.0/src/lib.rs -->
~~~rust
//! pretty: text in a frame.

/// frame draws a box around some lines.
pub fn frame(lines: &[String]) -> String {
    let width = lines.iter().map(|l| l.chars().count()).max().unwrap_or(0);
    let edge = format!("+{}+\n", "-".repeat(width + 2));
    let body: String = lines.iter().map(|l| format!("| {l:<width$} |\n")).collect();
    format!("{edge}{body}{edge}")
}

/// name is short, and good for a file.
pub fn name(title: &str) -> String {
    slug::slug(title)
}
~~~

<!-- file: world/when-0.3.0/Cargo.toml -->
~~~toml
[package]
name = "when"
version = "0.3.0"
edition = "2024"
~~~

<!-- file: world/when-0.3.0/src/lib.rs -->
~~~rust
//! when: a date from the number of days since 1970.

pub fn date(days: i64) -> String {
    // Years begin in March here, so the day that comes every four years is the last one.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day = z.rem_euclid(146_097);
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let rest = day - (365 * year + year / 4 - year / 100);
    let month = (5 * rest + 2) / 153;
    let (d, m) = (rest - (153 * month + 2) / 5 + 1, if month < 10 { month + 3 } else { month - 9 });
    format!("{:04}-{m:02}-{d:02}", year + era * 400 + i64::from(m <= 2))
}
~~~

Cargo believes a library only if it has a list with the hashes of all files. The real registry makes this list. Here, you do:

<!-- file: world.py -->
~~~python
"""world.py: plays the public registry. Each directory in world/ is one version of one crate, and gets the hashes that cargo checks."""
import hashlib
import json
from pathlib import Path

for crate in Path(__file__).parent.glob("world/*"):
    files = {str(f.relative_to(crate)): hashlib.sha256(f.read_bytes()).hexdigest()
             for f in sorted(crate.rglob("*")) if f.is_file() and f.name != ".cargo-checksum.json"}  # fmt: skip
    package = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
    (crate / ".cargo-checksum.json").write_text(json.dumps({"files": files, "package": package}))
~~~

## The program

A shop needs labels for its parcels. That's all it does:

<!-- file: app/.cargo/config.toml -->
~~~toml
# Instead of crates.io, ask our own little world. So nothing in this lab needs a network, and nothing bad can come from outside.
[source.crates-io]
replace-with = "world"

[source.world]
directory = "../world"
~~~

<!-- file: app/Cargo.toml -->
~~~toml
[package]
name = "labels"
version = "1.0.0"
edition = "2024"

[dependencies]
pretty = "1"
when = "0.3"
~~~

<!-- file: app/src/barcode.rs -->
~~~rust
//! Copied from an answer in a forum, years ago. Nobody remembers which one.

pub fn bars(text: &str) -> String {
    text.bytes().flat_map(|b| (0..8).map(move |i| if b >> i & 1 == 1 { '|' } else { '.' })).take(40).collect()
}
~~~

<!-- file: app/src/main.rs -->
~~~rust
//! labels TITLE TO: prints a label for a parcel.
mod barcode;

/// The list of all that's in this program, inside the program. So a file that somebody finds on a server can still say it.
#[used]
static INGREDIENTS: &str = concat!("\nINGREDIENTS<<\n", include_str!("../Cargo.lock"), "\n>>INGREDIENTS\n");

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [title, to] = &args[..] else { return eprintln!("labels TITLE TO") };
    let today = std::time::UNIX_EPOCH.elapsed().map_or(0, |t| t.as_secs() / 86_400);
    let lines = [format!("To: {to}"), format!("Parcel: {}", pretty::name(title)), format!("Sent: {}", when::date(today as i64)), barcode::bars(title)];
    print!("{}", pretty::frame(&lines));
}
~~~

You'll need `INGREDIENTS` in the first lesson.

<!-- run: python3 world.py && (cd app && cargo run -q --release -- "One Lamp" "Bob, Lagos") -->

~~~bash
python3 world.py
(cd app && cargo run -q --release -- "One Lamp" "Bob, Lagos")
~~~

~~~text
$ python3 world.py
$ (cd app && cargo run -q --release -- "One Lamp" "Bob, Lagos")
+------------------------------------------+
| To: Bob, Lagos                           |
| Parcel: one-lamp                         |
| Sent: 2026-12-29                         |
| ||||..|..|||.||.|.|..||......|....||..|. |
+------------------------------------------+
~~~

A label in 20 lines of your own. Count the files in `world/` that also had a part in it.
