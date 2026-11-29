# 10 Expose the parser to Python

> Module: Rust for systems · Time: ~6 h · Builds on: 09

## The problem

Your Python load generator from Core 02, `kload`, will soon need to read `klog` frames: to check what came back from Switchyard, or to replay a log as traffic. You could write the frame decoder a second time in Python. Then there are two decoders, and the day someone changes the header format, one of them is wrong and nothing tells you which.

Better to call the Rust decoder from Python. That's lesson 03's problem again, crossing a language boundary, with a twist: Python has a garbage collector and its own idea of who owns memory, and Python callers expect Python errors, not error codes. Get the boundary wrong and you get crashes that Python programmers can't debug, because the bug is in a language they can't see.

**PyO3** is a Rust library that generates the C-level glue Python's interpreter expects, safely. You write ordinary Rust functions with a few annotations; PyO3 handles converting arguments, managing Python's references and turning `Err` into exceptions. This lesson exposes one function, `decode_one`, and is careful about exactly one thing: who owns the bytes at each moment.

## The mental model

~~~text
 Python:  frame = bytes.fromhex("...")        a Python bytes object, owned by Python
          payload = decode_one(frame)
             │
             ▼  PyO3: check it's bytes, hold Python's lock (the GIL) for the call
 Rust:    input.as_bytes()                    BORROW Python's buffer: no copy, valid only during the call
          FrameCursor::new(...)                lesson 02's cursor, borrowing that buffer
          PyBytes::new(py, payload)            COPY the payload into a NEW Python bytes object
             │
             ▼  Ok(bytes) → returned value;  Err(PyValueError) → raised ValueError
 Python:  payload == b"job"                   owned by Python, independent of frame
~~~

## The pattern

**Each language owns its own memory, and errors cross as the caller's own kind.** Borrow the caller's buffer only for the length of the call. Return values the caller owns. Turn every Rust error into an exception the caller already knows how to handle, here `ValueError`, with a message that says what was wrong.

## Build it

### Step 1: A package that builds a Python extension

A Python **extension module** is a shared library (`.so` on Linux) that Python can `import`. Like Tokio, PyO3 stays out of `klog` itself, in its own small package. Create `checks/python/Cargo.toml`:

<!-- file: checks/python/Cargo.toml -->
~~~toml
[package]
name = "switchyard-python"
version = "0.1.0"
edition = "2024"

[lib]
name = "switchyard_frames"
crate-type = ["cdylib"]

[dependencies]
klog = { path = "../.." }
pyo3 = { version = "=0.27.2", features = ["extension-module", "abi3-py39"] }
~~~

- `crate-type = ["cdylib"]` builds a **C-compatible dynamic library** instead of a Rust library, the kind of file another program loads at run time.
- `name = "switchyard_frames"` is the module name Python will see, and it must match the `#[pymodule]` function below.
- The `extension-module` feature tells PyO3 the library will be loaded by a Python interpreter, so it doesn't link one in. `abi3-py39` builds against Python's **stable ABI**, so one build works on Python 3.9 and every later version.

### Step 2: The function Python calls

Create `checks/python/src/lib.rs`:

<!-- file: checks/python/src/lib.rs -->
~~~rust
use klog::frame_cursor::FrameCursor;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::PyBytes;

#[pyfunction]
fn decode_one<'py>(py: Python<'py>, input: &Bound<'py, PyBytes>) -> PyResult<Bound<'py, PyBytes>> {
    let mut cursor = FrameCursor::new(input.as_bytes());
    let payload = cursor
        .next_frame()
        .map_err(|error| PyValueError::new_err(error.to_string()))?
        .ok_or_else(|| PyValueError::new_err("incomplete frame"))?;
    if !cursor.remaining().is_empty() {
        return Err(PyValueError::new_err("extra bytes after frame"));
    }
    Ok(PyBytes::new(py, payload))
}

#[pymodule]
fn switchyard_frames(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_function(wrap_pyfunction!(decode_one, module)?)?;
    Ok(())
}
~~~

- `#[pyfunction]` makes `decode_one` callable from Python. PyO3 generates the wrapper that converts Python arguments into these Rust types, and checks them.
- `py: Python<'py>` is a token proving the code holds the **GIL**, the global lock that guards Python's objects. Anything that touches Python objects needs it, and the lifetime `'py` ties every Python reference in the function to "while we hold the lock".
- `input: &Bound<'py, PyBytes>` is a reference to a Python `bytes` object. If Python passes something else, PyO3 raises `TypeError` before your code runs.
- `input.as_bytes()` **borrows** the bytes inside the Python object as a `&[u8]`, with no copy. It's safe because Python `bytes` are immutable and the object can't be freed while this call holds a reference to it. The cursor borrows from that, as in lesson 02.
- `.map_err(|error| PyValueError::new_err(error.to_string()))?` turns a `RecordError` into a Python `ValueError` carrying the `Display` text from Core 04 lesson 06. `PyResult<T>` is `Result<T, PyErr>`, and PyO3 raises the `PyErr` on the Python side.
- `PyBytes::new(py, payload)` **copies** the payload into a new Python bytes object. It has to: the payload is a borrow of `frame`'s buffer, and Python code could drop `frame` while keeping the result. A copy owned by Python is safe for as long as Python keeps it.
- `#[pymodule]` defines the module itself, and adds the function to it.

### Step 3: Load it from Python

Usually a tool like `maturin` builds and installs extensions. Here, build with Cargo and load the file directly, so nothing is installed anywhere. Create `checks/python/check.py`:

<!-- file: checks/python/check.py -->
~~~python
import importlib.util
from pathlib import Path
import sys

path = Path(sys.argv[1]).resolve()
spec = importlib.util.spec_from_file_location("switchyard_frames", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

frame = bytes.fromhex("03000000 117863d6 389d964c 6a6f62")
if module.decode_one(frame) != b"job":
    raise RuntimeError("valid frame returned the wrong payload")

for data, message in (
    (frame[:-1], "incomplete frame"),
    (frame[:-1] + b"x", "payload checksum mismatch"),
    (frame + b"x", "extra bytes after frame"),
):
    try:
        module.decode_one(data)
    except ValueError as error:
        if message not in str(error):
            raise
    else:
        raise RuntimeError(f"expected ValueError: {message}")
print("PyO3 returned b'job' and rejected three malformed inputs")
~~~

`importlib.util.spec_from_file_location` imports a module from a file path, here the `.so` Cargo built. The script checks one valid frame and three bad ones, and insists each bad one raises `ValueError` with the right message.

Create `scripts/check-integrations.sh`, which runs the Loom, Tokio and Python checks together:

<!-- file: scripts/check-integrations.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail

cargo fmt --check --manifest-path checks/loom/Cargo.toml
cargo test --quiet --manifest-path checks/loom/Cargo.toml
cargo fmt --check --manifest-path checks/tokio/Cargo.toml
cargo test --quiet --manifest-path checks/tokio/Cargo.toml
cargo run --quiet --manifest-path checks/tokio/Cargo.toml
cargo fmt --check --manifest-path checks/python/Cargo.toml
export PYO3_PYTHON
PYO3_PYTHON=$(command -v python3)
cargo build --quiet --manifest-path checks/python/Cargo.toml
target=$(cargo metadata --no-deps --format-version 1 --manifest-path checks/python/Cargo.toml |
  python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])')
python3 checks/python/check.py "$target/debug/libswitchyard_frames.so"
~~~

`PYO3_PYTHON` tells PyO3's build which interpreter to build for, the same `python3` that runs the check. The `cargo metadata` line finds where Cargo put the library.

~~~bash
bash scripts/check-integrations.sh
~~~

~~~text
running 3 tests
...
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
running 1 test
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
received ["one", "two"]
PyO3 returned b'job' and rejected three malformed inputs
~~~

(Empty test runs are left out.) Loom's three model tests, the Tokio test and program, and the Python extension all pass.

Now use the module the way a Python programmer would. Save this as `~/scratch/session.py`:

~~~python
import importlib.util, sys
spec = importlib.util.spec_from_file_location("switchyard_frames", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
frame = bytes.fromhex("03000000 117863d6 389d964c 6a6f62")
out = m.decode_one(frame)
print(repr(out), type(out).__name__)
for bad in (frame[:5], frame[:-1] + b"x"):
    try:
        m.decode_one(bad)
    except ValueError as error:
        print("ValueError:", error)
try:
    m.decode_one("job")
except TypeError as error:
    print("TypeError:", error)
~~~

~~~bash
python3 ~/scratch/session.py checks/python/target/debug/libswitchyard_frames.so
~~~

~~~text
b'job' bytes
ValueError: incomplete frame
ValueError: payload checksum mismatch
TypeError: argument 'input': 'str' object cannot be cast as 'bytes'
~~~

To Python, this is an ordinary function. It returns ordinary `bytes`, and raises `ValueError` with the same messages `klog cat` printed in Core 04. Passing a `str` was caught by PyO3's argument conversion with a `TypeError`, before any Rust code saw it. There's no way, from Python, to make the Rust side read a wrong length or keep a dangling pointer: the unsafe parts of the boundary are PyO3's, and it's checked them.

### Step 4: The module gate

The gate checks everything this module built. Run the native part from the Blueprint repository:

~~~bash
cd ~/Nicholas-Engineering-Blueprint
bash 2-core/05-rust-for-systems/gate/run.sh ~/blueprint/klog
cd ~/blueprint/klog
~~~

<!-- run: bash "$BLUEPRINT_ROOT/2-core/05-rust-for-systems/gate/run.sh" "$PWD" -->

~~~text
transferred 20000 ordered values
...
native parser, FFI, executor, and ring checks passed
~~~

That's formatting, Clippy, every unit test, the C wrapper, the executor and the 20,000-value ring transfer. Add `--extended` to also run `check-integrations.sh` and every nightly tool from lesson 07, in order: Miri, TSan, ASan and the fuzzer. The full run takes a few minutes, mostly rebuilding the standard library with sanitizers, and its result is in the module's evidence folder. Each tool prints what it covered, `transferred 32 ordered values` under Miri, `20000` under TSan and `Done 10000 runs` from the fuzzer, so a pass always says how much was checked.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. Where in `decode_one` is memory borrowed, and where is it allocated? What would break if it returned the payload slice without copying?
2. A teammate wants `decode_one` to accept any number of frames and return a list. What must change about the "extra bytes" check, and which lesson's code already does the hard part?
3. Why does the Python package use `abi3-py39`?

<details>
<summary>Answers</summary>

1. Borrowed: `input.as_bytes()`, and the cursor's payload slice inside it. Allocated: `PyBytes::new`, a new Python object. Python can't hold a Rust borrow at all: if you return the `&[u8]` itself, PyO3 converts it into a new `bytes` object anyway, by copying. The copy is what makes the result safe to keep after `frame` is gone. A zero-copy design would need a Python object that keeps `frame` alive, such as a `memoryview`, at the cost of more code.
2. Loop with `next_frame` until `Ok(None)`, pushing each payload into a `PyList` (or a `Vec` PyO3 converts), and treat leftover bytes as "incomplete" rather than "extra". Lesson 02's cursor already does the walking; the fuzz target in lesson 07 shows the loop.
3. So one compiled library works on every Python from 3.9 on. Without it, the `.so` is tied to the exact Python version it was built against.

</details>

This proves Python can call the Rust decoder, gets `bytes` it owns, and sees every malformed frame as a `ValueError`. It doesn't package the module for `pip`, which is `maturin`'s job, and Core 06 doesn't need it: it puts these frames on a socket between Go and Rust instead.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `ImportError: dynamic module does not define module export function (PyInit_switchyard_frames)` | The `[lib] name` and the `#[pymodule]` function's name differ | Make them the same |
| `TypeError: argument 'input': 'str' object cannot be cast as 'bytes'` | Passing text, not bytes | Pass `bytes` (`b"..."` or `bytes.fromhex(...)`) |
| `ValueError: extra bytes after frame` | Two frames, or a frame plus padding | `decode_one` accepts exactly one frame |
| The build fails looking for Python | PyO3 can't find an interpreter | Set `PYO3_PYTHON` to your `python3`, as the script does |
| `undefined symbol: Py...` when importing | Built without `extension-module`, or for another Python | Keep the feature, and build with the interpreter that imports it |
| The gate's `--extended` run stops at a nightly tool | Missing nightly, Miri, `rust-src` or `cargo-fuzz` | Install them as in lesson 07 |

Read more: [The PyO3 user guide](https://pyo3.rs/), chapters "Python modules", "Python functions" and "Error handling".
