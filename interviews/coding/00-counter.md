# Round 00: a counter, worked

> 20 minutes · Go and Rust · The only round with its code shown

Most practical rounds have the same frame around a different middle: listen, give each client a thread, read lines, share something safely, answer. Learn the frame here, so that you can write it in five minutes and spend the other forty on the question.

## The question

Build `counter`. It's started like this:

~~~bash
./counter -listen 127.0.0.1:9000
~~~

Clients connect over TCP and send lines. Each line is a key. The answer to each line is how often that key has been sent so far, by anybody:

~~~text
$ nc 127.0.0.1 9000
apple
1
apple
2
pear
1
~~~

- Many clients can be connected at the same time, and no count may get lost.
- A client that connects and says nothing, or only half a line, must not hold up the others.
- A line has at most 1 KiB. For a longer one, answer with something that starts with `error`, and close that connection.

## The first five minutes: no code

Say these out loud, in this order:

1. **The data.** One map from key to number. Everybody shares it.
2. **Who runs at the same time?** One goroutine or thread for each client. The map is the only thing they share, so it gets one lock.
3. **The hard part.** Adding one and reading the result must be *one* step under the lock. If they're two, two clients can get the same number.
4. **What a bad client can do.** Say nothing: it only holds up its own thread. Send an endless line: so the reader needs a limit. Send endless *different* keys: the map grows for ever. Nobody asked for that here, so say it, and don't build it.
5. **What you leave out.** A limit on the number of clients. A clean shutdown.

That took two minutes, and the interviewer already knows a lot about you.

## In Go

<!-- file: go/go.mod -->
~~~text
module counter

go 1.26
~~~

<!-- file: go/main.go -->
~~~go
// counter answers every line KEY with how often it has seen that key.
package main

import (
	"bufio"
	"flag"
	"fmt"
	"log"
	"net"
	"sync"
)

type counts struct {
	mu   sync.Mutex
	seen map[string]int
}

func (c *counts) add(key string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.seen[key]++
	return c.seen[key]
}

func main() {
	listen := flag.String("listen", "127.0.0.1:9000", "where clients reach us")
	flag.Parse()
	l, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	c := &counts{seen: map[string]int{}}
	for {
		conn, err := l.Accept()
		if err != nil {
			log.Fatal(err)
		}
		go serve(conn, c)
	}
}

// serve answers one client until it goes away.
func serve(conn net.Conn, c *counts) {
	defer conn.Close()
	in := bufio.NewScanner(conn)
	in.Buffer(make([]byte, 1024), 1024)
	out := bufio.NewWriter(conn)
	for in.Scan() {
		fmt.Fprintf(out, "%d\n", c.add(in.Text()))
		if err := out.Flush(); err != nil {
			return
		}
	}
	if in.Err() == bufio.ErrTooLong {
		fmt.Fprintln(conn, "error: a line has at most 1 KiB")
	}
}
~~~

Look at `add`. It's a method, so nobody can touch the map without the lock by accident, and it returns the new number, so nobody has to ask again.

<!-- run: cd go && test -z "$(gofmt -l .)" && go vet ./... && go build -race -o counter . && python3 -B "$BLUEPRINT_ROOT/interviews/coding/check.py" counter ./counter -->

~~~bash
cd go
go build -race -o counter .
python3 "$BLUEPRINT_ROOT/interviews/coding/check.py" counter ./counter
~~~

~~~text
PASS  counts each key
PASS  no count is lost (20 clients, 40,000 lines)
PASS  silent clients hold up nobody
PASS  a line over 1 KiB is an error for that client only

counter: every check passed
~~~

`BLUEPRINT_ROOT` is the folder where you have this repository. Build with `-race` while you practise. It finds a forgotten lock even when the numbers happen to be right.

## In Rust

The same thing with the standard library only, because in many rounds you can't add crates:

<!-- file: rust/Cargo.toml -->
~~~toml
[package]
name = "counter"
version = "0.1.0"
edition = "2024"
~~~

<!-- file: rust/src/main.rs -->
~~~rust
//! counter answers every line KEY with how often it has seen that key.

use std::collections::HashMap;
use std::env;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;

const LONGEST: u64 = 1024;

#[derive(Default)]
struct Counts(Mutex<HashMap<Vec<u8>, u64>>);

impl Counts {
    fn add(&self, key: &[u8]) -> u64 {
        let mut seen = self.0.lock().unwrap();
        let n = seen.entry(key.to_vec()).or_default();
        *n += 1;
        *n
    }
}

fn main() -> io::Result<()> {
    let args: Vec<String> = env::args().collect();
    let [_, flag, address] = &args[..] else {
        panic!("usage: counter -listen ADDRESS");
    };
    assert_eq!(flag, "-listen");
    let counts = Arc::new(Counts::default());
    for stream in TcpListener::bind(address)?.incoming() {
        let (stream, counts) = (stream?, counts.clone());
        thread::spawn(move || serve(stream, &counts));
    }
    Ok(())
}

/// Answers one client until it goes away.
fn serve(mut stream: TcpStream, counts: &Counts) -> io::Result<()> {
    let mut lines = BufReader::new(stream.try_clone()?);
    let mut line = vec![];
    loop {
        line.clear();
        let n = lines
            .by_ref()
            .take(LONGEST + 1)
            .read_until(b'\n', &mut line)?;
        if line.pop_if(|last| *last == b'\n').is_none() {
            if n as u64 > LONGEST {
                writeln!(stream, "error: a line has at most 1 KiB")?;
            }
            return Ok(());
        }
        writeln!(stream, "{}", counts.add(&line))?;
    }
}
~~~

Here the compiler does some of the work. The map is *inside* the `Mutex`, so there's no way to reach it without the lock. `take` limits how much one line may read, and it has to be there **before** `read_until`, because afterwards the endless line is already in your memory.

<!-- run: cd rust && cargo fmt --check && cargo clippy -q -- -D warnings && cargo build -q --release && python3 -B "$BLUEPRINT_ROOT/interviews/coding/check.py" counter target/release/counter -->

~~~bash
cd rust
cargo build --release
python3 "$BLUEPRINT_ROOT/interviews/coding/check.py" counter target/release/counter
~~~

## Break it

Make the add two steps: read the number under the lock, let go, and write it back under the lock again. Every access is still protected, so the race detector is silent. The checker isn't:

<!-- run: cp -r go broken && cd broken && python3 -c "import pathlib; p=pathlib.Path('main.go'); s=p.read_text(); a='\tc.seen[key]++\n\treturn c.seen[key]\n'; assert s.count(a)==1; p.write_text(s.replace(a,'\tn := c.seen[key]\n\tc.mu.Unlock()\n\tc.mu.Lock()\n\tc.seen[key] = n + 1\n\treturn n + 1\n'))" && go build -o counter . && { ! python3 -B "$BLUEPRINT_ROOT/interviews/coding/check.py" counter ./counter > out.txt; } && grep -q '^FAIL  no count is lost' out.txt && cd .. && rm -r broken -->

~~~text
FAIL  no count is lost
      20 clients counted to 2,000 each. The next answer should be 40001, not 39803
~~~

If an interviewer asks "is this thread-safe?", they mean this, and not only whether there's a lock.

## Now without looking

Close this page. Write the counter again from an empty folder, in your interview language, with the clock running. Do it on two or three days, until it takes less than ten minutes. Then take [round 01](01-limiter.md).
