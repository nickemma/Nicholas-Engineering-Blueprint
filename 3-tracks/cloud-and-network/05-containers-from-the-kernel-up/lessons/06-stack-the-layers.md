# 06 Stack the layers

> Cloud and network track: Containers from the kernel up · Time: ~9 h · Builds on: 05

## The problem

You have seven directories for Redis, and none of them is a file system you could run it in. You could copy them over each other, for each container. Redis takes 40 MB, so twenty of them would take 800 MB, and starting one would mean waiting for a copy.

And the last lesson ended with a container that wrote into the store. The directory's name says what's in it, and the container made that a lie.

## The mental model

**overlayfs** shows several directories as one. Nothing is copied. To find a file, the kernel looks through the layers from the top, and takes the first one it sees.

~~~text
 what the container sees      a (new)     c        d/y
                                 ▲        ▲         ▲
 upper   (this container) ─── a (new)    ▒b▒       d/ ▒opaque▒ ─ y       writable
 layer 2 (shared)         ───────────── b, c                             never changed
 layer 1 (shared)         ─── a (old) ────────── d/ ─ x                  never changed
~~~

Three rules explain everything:

| You | What happens in the top layer |
|---|---|
| change `a` | The *whole* file is copied up first. Then the copy is changed |
| delete `b` | It can't be removed from the layers below. So a **whiteout** covers it: a mark that says "nothing here" |
| delete `d` and make a new one | The new directory is marked **opaque**: whatever is below it doesn't show |

## The pattern

**Never change what's shared. Write down the difference.** Git does it with commits, databases with snapshots, and the kernel does it for every process you start, with memory. It makes a copy cheap, throwing it away cheaper, and sharing safe. You pay when you change something big for the first time.

## Build it

### Step 1: Stack two directories by hand

`unshare -rm` gives you a shell in which you may mount:

~~~bash
mkdir /tmp/l06 && cd /tmp/l06 && unshare -rm sh
mkdir lower upper work root
echo one > lower/a; echo two > lower/b; mkdir lower/d; echo old > lower/d/x
mount -t overlay overlay -o userxattr,lowerdir=lower,upperdir=upper,workdir=work root
ls root
echo changed >> root/a; rm root/b; rm -r root/d; mkdir root/d
stat -c '%n: %F' upper/*; cat lower/a lower/b
python3 -c 'import os; print(os.getxattr("upper/d", "user.overlay.opaque"))'
~~~

~~~text
a
b
d
upper/a: regular file
upper/b: character special file
upper/d: directory
one
two
b'y'
~~~

There they are, all three rules, as plain files that you can look at. The whiteout is a device with the number 0:0, which no real device has. The mark for "opaque" is an extended attribute: a name and a value that hang on a file. `userxattr` tells overlayfs to use names that everybody may set, and not only root.

`lower` is as it was. And `work`? overlayfs prepares its changes there, and then moves them into place in one go. If the machine stops in the middle, there's no half-copied file in `upper`.

Now for the price. Leave the shell with `exit`, and try a big file:

~~~bash
mkdir -p big/lower big/upper big/work big/root; cd big
head -c 1G /dev/urandom > lower/big; sync; unshare -rm bash
mount -t overlay overlay -o userxattr,lowerdir=lower,upperdir=upper,workdir=work root
time sh -c 'printf x >> root/big'
time sh -c 'printf x >> root/big'
du -sh upper; exit
~~~

~~~text
real	0m1.649s
real	0m0.002s
1.1G	upper
~~~

One byte: 1.6 seconds and a gigabyte. The next byte: 2 milliseconds. What does that mean for a database whose files are part of the image?

<details>
<summary>Answer</summary>

The first write to each file copies all of it, while a query waits. After that it's as fast as before, but the data is in the container's top layer, and goes when the container goes. Data belongs in a volume, which isn't part of the stack at all. That's Step 4.

</details>

### Step 2: Understand what a layer deletes

A layer in an image needs to say "deleted" as well. But a `tar` archive for everybody can't use a trick of one Linux file system. So images have their own way, with special names:

- `.wh.b` means that `b` from the layers below is gone.
- `.wh..wh..opq` means that everything in this directory from below is gone.

Our unpacker has treated these as normal files. Now it translates them:

<!-- edit: runbox/src/unpack.rs -->
~~~rust

use std::collections::BTreeMap;
~~~

Replace it with:

~~~rust

use std::cmp::Reverse;
use std::collections::BTreeMap;
~~~

<!-- edit: runbox/src/unpack.rs -->
~~~rust
    let mut done = Unpacked::default();
    let mut directories = BTreeMap::new();
    while let Some(entry) = archive.next_entry()? {
~~~

Replace it with:

~~~rust
    let mut done = Unpacked::default();
    let mut later = Later::default();
    while let Some(entry) = archive.next_entry()? {
~~~

<!-- edit: runbox/src/unpack.rs -->
~~~rust
            done.skipped += 1;
        } else if let Err(e) = put(root.as_fd(), &entry, &mut archive, &mut directories) {
            let name = entry.path.escape_ascii();
~~~

Replace it with:

~~~rust
            done.skipped += 1;
        } else if let Err(e) = put(root.as_fd(), &entry, &mut archive, &mut later) {
            let name = entry.path.escape_ascii();
~~~

<!-- edit: runbox/src/unpack.rs -->
~~~rust
    }
    // A directory that we may not write to is no place to put files. So its permissions come
    // last, and those of inner directories before the outer ones.
    for (path, mode) in directories.iter().rev() {
        sys::set_mode(open_directory(root.as_fd(), path)?.as_fd(), *mode)?;
    }
    Ok(done)
}
~~~

Replace it with:

~~~rust
    }
    hide(root.as_fd(), &mut later)?;
    // A directory that we may not write to is no place to put files. So its permissions come
    // last, and those of inner directories before the outer ones.
    for (path, mode) in later.modes.iter().rev() {
        sys::set_mode(open_directory(root.as_fd(), path)?.as_fd(), *mode)?;
    }
    Ok(done)
}

/// What has to wait until everything is unpacked. All of these are paths of directories, except
/// the last name in `hidden`.
#[derive(Default)]
struct Later {
    modes: BTreeMap<Vec<CString>, u32>,
    hidden: Vec<Vec<CString>>,
    opaque: Vec<Vec<CString>>,
}

impl Later {
    /// A file called `.wh.NAME` says that NAME from the layers below is gone. And `.wh..wh..opq`
    /// says that about everything in its directory.
    fn remember(&mut self, name: &[u8], parents: &[CString]) -> io::Result<()> {
        if name == b".wh..opq" {
            self.opaque.push(parents.to_vec());
        } else if !name.starts_with(b".wh.") {
            let hidden = names(name)?;
            if hidden.len() != 1 {
                let message = "it hides something without a name";
                return Err(io::Error::new(io::ErrorKind::InvalidData, message));
            }
            self.hidden.push([parents, &hidden[..]].concat());
        }
        Ok(())
    }
}

/// Hides what's gone, in the way that overlayfs understands. This layer's own files stay, so
/// if there's a new directory with the same name, only the old contents may go.
fn hide(root: BorrowedFd, later: &mut Later) -> io::Result<()> {
    for path in &later.opaque {
        sys::make_opaque(make_directories(root, path)?.as_fd())?;
    }
    // The deepest first: `a/.wh.b` is a reason for a directory `a`, and `.wh.a` has to know.
    later.hidden.sort_by_key(|path| Reverse(path.len()));
    for path in &later.hidden {
        let (name, parents) = path.split_last().expect("it has a name");
        let parent = make_directories(root, parents)?;
        let parent = parent.as_fd();
        match sys::whiteout(parent, name) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                if let Ok(directory) = sys::open_directory_at(parent, name) {
                    sys::make_opaque(directory.as_fd())?;
                }
            }
            result => result?,
        }
    }
    Ok(())
}
~~~

<!-- edit: runbox/src/unpack.rs -->
~~~rust
    contents: &mut impl Read,
    directories: &mut BTreeMap<Vec<CString>, u32>,
) -> io::Result<()> {
~~~

Replace it with:

~~~rust
    contents: &mut impl Read,
    later: &mut Later,
) -> io::Result<()> {
~~~

<!-- edit: runbox/src/unpack.rs -->
~~~rust
    };
    let parent = make_directories(root, parents)?;
~~~

Replace it with:

~~~rust
    };
    if let Some(name) = name.to_bytes().strip_prefix(b".wh.") {
        return later.remember(name, parents);
    }
    let parent = make_directories(root, parents)?;
~~~

<!-- edit: runbox/src/unpack.rs -->
~~~rust
        make_directory(parent, name)?;
        directories.insert(path, entry.mode & 0o3777);
        return Ok(());
~~~

Replace it with:

~~~rust
        make_directory(parent, name)?;
        later.modes.insert(path, entry.mode & 0o3777);
        return Ok(());
~~~

The marks wait until the whole archive is unpacked, because their order in it means nothing. The case to think about is an archive with `.wh.d` *and* a new `d/`. The old one goes and the new one stays. A whiteout can't be in the same place as the directory, so the directory becomes opaque instead.

And there's an attack in it. What does `.wh...` hide? Take the first four characters away, and it's `..`. So the rest goes through `names`, like every other name.

<!-- edit: runbox/src/sys.rs -->
~~~rust
    check(unsafe { libc::syncfs(inside.as_raw_fd()) }.into()).map(drop)
}
~~~

Replace it with:

~~~rust
    check(unsafe { libc::syncfs(inside.as_raw_fd()) }.into()).map(drop)
}

/// Goes to a directory.
pub fn enter(path: &CStr) -> io::Result<()> {
    // SAFETY: a string that ends in zero.
    check(unsafe { libc::chdir(path.as_ptr()) } as c_long).map(drop)
}

/// Makes the mark that says "nothing here, whatever the layers below have". It looks like a
/// device, number 0:0. That's the one device that everybody may make.
pub fn whiteout(parent: BorrowedFd, name: &CStr) -> io::Result<()> {
    // SAFETY: a string that ends in zero.
    let made = unsafe { libc::mknodat(parent.as_raw_fd(), name.as_ptr(), libc::S_IFCHR, 0) };
    check(made as c_long).map(drop)
}

/// Marks a directory as complete: what the layers below have in it doesn't show.
pub fn make_opaque(directory: BorrowedFd) -> io::Result<()> {
    let (name, value) = (c"user.overlay.opaque", b"y");
    // SAFETY: a string that ends in zero, and a value with its length.
    let set = unsafe {
        let value = value.as_ptr().cast();
        libc::fsetxattr(directory.as_raw_fd(), name.as_ptr(), value, 1, 0)
    };
    check(set as c_long).map(drop)
}
~~~

Making devices needs root, for good reasons. A whiteout is the exception. The kernel lets everybody make one since version 5.8, because it leads nowhere.

### Step 3: A top layer for each container

<!-- file: runbox/src/stack.rs -->
~~~rust
//! Lays read-only layers over each other, with a writable one on top for each container.

use std::ffi::CString;
use std::fs::{self, File, TryLockError};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use crate::start::c_string;
use crate::store::remove_tree;

/// Mount options have to fit into one page of memory, with the zero at their end. The kernel
/// doesn't complain about more. It cuts them off.
const LONGEST: usize = 4095;

/// The directories that become one. All names are relative to `layers`, so that the options stay
/// short, and nobody's home directory can put a comma or a colon in them.
///
/// ```text
/// layers/<digest>/         shared by all containers, and never changed
/// containers/<id>/upper    what this container changed
/// containers/<id>/work     overlayfs prepares its changes here
/// containers/<id>/root     where the result is mounted, in the container only
/// ```
pub struct Stack {
    pub layers: PathBuf,
    pub target: CString,
    pub options: CString,
    own: PathBuf,
    /// As long as we live, we hold a lock on `own`. It goes when we do, however that happens.
    _alive: File,
}

impl Stack {
    /// `lower` are the layers' names, the lowest first.
    pub fn new(store: &Path, lower: &[&str]) -> io::Result<Stack> {
        let containers = store.join("containers");
        fs::create_dir_all(&containers)?;
        // Between making a directory and locking it, it looks abandoned. So one at a time.
        let turn = File::open(&containers)?;
        turn.lock()?;
        sweep(&containers)?;
        let id = new_id()?;
        let own = containers.join(&id);
        fs::create_dir(&own)?;
        let alive = File::open(&own)?;
        alive.lock()?;
        for name in ["upper", "work", "root"] {
            fs::create_dir(own.join(name))?;
        }
        let own_name = format!("../containers/{id}");
        // It wants the highest first. `userxattr` is for those who aren't root.
        let lower: Vec<&str> = lower.iter().rev().copied().collect();
        let options = format!(
            "userxattr,upperdir={own_name}/upper,workdir={own_name}/work,lowerdir={}",
            lower.join(":")
        );
        // From here on, dropping it cleans up.
        let stack = Stack {
            layers: store.join("layers"),
            target: c_string(&format!("{own_name}/root"))?,
            options: c_string(&options)?,
            own,
            _alive: alive,
        };
        if options.len() > LONGEST {
            let message = format!("{} layers are too many", lower.len());
            return Err(io::Error::other(message));
        }
        Ok(stack)
    }
}

impl Drop for Stack {
    fn drop(&mut self) {
        let _ = remove_tree(&self.own); // or the next one sweeps it up
    }
}

/// Removes what containers left behind whose `rb` was killed.
fn sweep(containers: &Path) -> io::Result<()> {
    for entry in fs::read_dir(containers)? {
        let path = entry?.path();
        match File::open(&path)?.try_lock() {
            Ok(()) => remove_tree(&path)?,
            Err(TryLockError::WouldBlock) => {} // somebody's alive
            Err(TryLockError::Error(e)) => return Err(e),
        }
    }
    Ok(())
}

fn new_id() -> io::Result<String> {
    let mut id = [0; 6];
    File::open("/dev/urandom")?.read_exact(&mut id)?;
    Ok(id.iter().map(|b| format!("{b:02x}")).collect())
}
~~~

- **Short names.** The options must fit in 4,096 bytes, and one digest has 64 characters. If they don't fit, the kernel cuts them off, somewhere in the middle of a name, and then says that there's no such directory. You could search for that one for a long time. So the child goes to `layers` first and uses names without a path, which is enough for about 60 layers. And `LONGEST` makes the limit an error with a reason.
- **A lock says who's alive.** A program that gets `SIGKILL` can't clean up. Its locks go, though, because the kernel takes them away. So a directory that nobody has locked has no owner any more, and the next container sweeps it up. A file with a process ID in it would do nearly the same. But process IDs are used again, and then a stranger protects your rubbish.

<!-- edit: runbox/src/root.rs -->
~~~rust
use std::io;
use std::path::Path;

use libc::{MS_BIND, MS_NODEV, MS_NOEXEC, MS_NOSUID, MS_PRIVATE, MS_RDONLY, MS_REC};

use crate::start::c_string;
~~~

Replace it with:

~~~rust
use std::io;
use std::os::unix::ffi::OsStringExt;
use std::path::{Path, PathBuf};

use libc::{MS_BIND, MS_NODEV, MS_NOEXEC, MS_NOSUID, MS_PRIVATE, MS_RDONLY, MS_REC};

use crate::stack::Stack;
use crate::start::c_string;
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
    },
    Pivot(CString),
    Directory(&'static CStr),
~~~

Replace it with:

~~~rust
    },
    /// Goes to the first, and mounts layers on the second.
    Stack {
        layers: CString,
        target: CString,
        options: CString,
    },
    Pivot(CString),
    /// Shows a directory of the old root in the new one.
    Volume(CString, CString),
    Directory(&'static CStr),
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
            Step::Own(path) => sys::mount(path, path, c"", MS_BIND | MS_REC, c""),
            Step::Pivot(root) => sys::pivot(root),
            Step::Directory(path) => sys::directory(path),
~~~

Replace it with:

~~~rust
            Step::Own(path) => sys::mount(path, path, c"", MS_BIND | MS_REC, c""),
            Step::Stack {
                layers,
                target,
                options,
            } => {
                sys::enter(layers)?;
                sys::mount(c"overlay", target, c"overlay", 0, options)
            }
            Step::Pivot(root) => sys::pivot(root),
            Step::Volume(source, target) => {
                sys::directory(target)?;
                sys::mount(source, target, c"", MS_BIND | MS_REC, c"")
            }
            Step::Directory(path) => sys::directory(path),
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
            Step::Own(path) => write!(f, "mount {path:?} on itself"),
            Step::Pivot(root) => write!(f, "make {root:?} the root"),
~~~

Replace it with:

~~~rust
            Step::Own(path) => write!(f, "mount {path:?} on itself"),
            Step::Stack { .. } => write!(f, "lay the layers over each other"),
            Step::Volume(source, target) => write!(f, "mount /{source:?} on {target:?}"),
            Step::Pivot(root) => write!(f, "make {root:?} the root"),
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust

pub fn steps(root: &Path) -> io::Result<Vec<Step>> {
    let root = root
        .canonicalize()
        .map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", root.display())))?;
    let root = c_string(
        root.to_str()
            .ok_or_else(|| io::Error::other("the root's path isn't UTF-8"))?,
    )?;
    let safe = MS_NOSUID | MS_NODEV | MS_NOEXEC;
    let mut steps = vec![
        // What we mount stays in here, and what's mounted out there from now on stays there.
        mount(c"none", c"/", c"", MS_REC | MS_PRIVATE, c""),
        // Only a mount can become the root, so mount the directory on itself.
        Step::Own(root.clone()),
        Step::Pivot(root),
        // From here on, absolute paths can't leave the new root, not even through a link that
~~~

Replace it with:

~~~rust

/// Where a container's `/` comes from.
pub enum Root {
    /// This directory. What the container changes is changed.
    Directory(PathBuf),
    /// Layers that stay as they are, and a new one on top.
    Stack(Stack),
}

impl From<&Path> for Root {
    fn from(path: &Path) -> Root {
        Root::Directory(path.into())
    }
}

/// `volumes` are pairs: a directory of ours, and where it goes in the container.
pub fn steps(root: &Root, volumes: &[(PathBuf, String)]) -> io::Result<Vec<Step>> {
    // What we mount stays in here, and what's mounted out there from now on stays there.
    let mut steps = vec![mount(c"none", c"/", c"", MS_REC | MS_PRIVATE, c"")];
    match root {
        // Only a mount can become the root, so mount the directory on itself.
        Root::Directory(path) => {
            let path = absolute(path)?;
            steps.extend([Step::Own(path.clone()), Step::Pivot(path)]);
        }
        Root::Stack(stack) => steps.extend([
            Step::Stack {
                layers: absolute(&stack.layers)?,
                target: stack.target.clone(),
                options: stack.options.clone(),
            },
            Step::Pivot(stack.target.clone()),
        ]),
    }
    let safe = MS_NOSUID | MS_NODEV | MS_NOEXEC;
    steps.extend([
        // From here on, absolute paths can't leave the new root, not even through a link that
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
        ),
    ];
    for (old, new) in DEVICES {
~~~

Replace it with:

~~~rust
        ),
    ]);
    for (old, new) in DEVICES {
~~~

<!-- edit: runbox/src/root.rs -->
~~~rust
        Step::Link(c"/proc/self/fd/2", c"/dev/stderr"),
        // The devices came from there, so this comes last.
        Step::LeaveOldRoot,
    ]);
    Ok(steps)
}
~~~

Replace it with:

~~~rust
        Step::Link(c"/proc/self/fd/2", c"/dev/stderr"),
    ]);
    for (source, target) in volumes {
        // Like the devices, it's reached from the old root. The target is a path in the new one.
        let source = absolute(source)?.into_bytes();
        let source = CString::new(source[1..].to_vec())?;
        steps.push(Step::Volume(source, c_string(target)?));
    }
    // All of these came from there, so this comes last.
    steps.push(Step::LeaveOldRoot);
    Ok(steps)
}

fn absolute(path: &Path) -> io::Result<CString> {
    let absolute = path
        .canonicalize()
        .map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", path.display())))?;
    Ok(CString::new(absolute.into_os_string().into_vec())?)
}
~~~

`Volume` works like the devices in lesson 02. The source is reached from the old root, where we still are. The target is an absolute path in the new one. If the image has a link in that place, it leads somewhere *inside*. Do it the other way round, mount first and change the root later, and a link in the image chooses where on your machine you mount. That was a real hole in real runtimes, more than once.

### Step 4: Run what the image says

The image knows its command, its environment and where to start. This is where they arrive:

<!-- edit: runbox/src/start.rs -->
~~~rust
use crate::limit::{Group, Limits, Usage};
use crate::root;
use crate::sys::{self, Side};
~~~

Replace it with:

~~~rust
use crate::limit::{Group, Limits, Usage};
use crate::root::{self, Root};
use crate::sys::{self, Side};
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust

pub struct Spec {
    /// The directory that becomes the program's `/`.
    pub root: PathBuf,
    /// The program's path, then its arguments.
    pub command: Vec<String>,
    pub hostname: String,
~~~

Replace it with:

~~~rust

const PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

pub struct Spec {
    pub root: Root,
    /// Directories of ours, and where the container sees them. What's written there stays.
    pub volumes: Vec<(PathBuf, String)>,
    /// The program, then its arguments.
    pub command: Vec<String>,
    /// Where it starts.
    pub directory: String,
    pub hostname: String,
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust

/// Something the new process does before it becomes the program. All of it is ready before
~~~

Replace it with:

~~~rust

impl Spec {
    /// Only what's needed. Change the rest as you like.
    pub fn new(root: impl Into<Root>, command: &[&str]) -> Spec {
        Spec {
            root: root.into(),
            volumes: vec![],
            command: command.iter().map(|s| s.to_string()).collect(),
            directory: "/".into(),
            hostname: "box".into(),
            env: vec![format!("PATH={PATH}")],
            cgroups: None,
            limits: Limits::default(),
        }
    }
}

/// Something the new process does before it becomes the program. All of it is ready before
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    Fs(root::Step),
    Exec(CString, Strings, Strings),
}
~~~

Replace it with:

~~~rust
    Fs(root::Step),
    Enter(CString),
    /// The first of these files that's there, with its arguments and its environment.
    Exec(Vec<CString>, Strings, Strings),
}
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::Fs(step) => step.run(),
            Step::Exec(path, args, env) => {
                // SAFETY: a valid path, and two lists that end with a null pointer.
                unsafe { libc::execve(path.as_ptr(), args.pointers(), env.pointers()) };
                Err(io::Error::last_os_error()) // it only returns if it failed
            }
~~~

Replace it with:

~~~rust
            Step::Fs(step) => step.run(),
            Step::Enter(path) => sys::enter(path),
            Step::Exec(paths, args, env) => {
                let mut why = io::Error::from_raw_os_error(libc::ENOENT);
                for path in paths {
                    // SAFETY: a valid path, and two lists that end with a null pointer.
                    unsafe { libc::execve(path.as_ptr(), args.pointers(), env.pointers()) };
                    // It only returns if it failed.
                    let e = io::Error::last_os_error();
                    match e.raw_os_error() {
                        Some(libc::ENOENT | libc::ENOTDIR) => {}
                        Some(libc::EACCES) => why = e, // a later one may still do
                        _ => return Err(e),
                    }
                }
                Err(why)
            }
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            Step::Fs(step) => step.fmt(f),
            Step::Exec(path, ..) => write!(f, "run {path:?}"),
        }
~~~

Replace it with:

~~~rust
            Step::Fs(step) => step.fmt(f),
            Step::Enter(path) => write!(f, "go to {path:?}"),
            Step::Exec(_, args, _) => write!(f, "run {:?}", args.owned[0]),
        }
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    pointers: Vec<*const c_char>,
    _owned: Vec<CString>, // what the pointers point to
}
~~~

Replace it with:

~~~rust
    pointers: Vec<*const c_char>,
    owned: Vec<CString>, // what the pointers point to
}
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
            .collect();
        Ok(Strings {
            pointers,
            _owned: owned,
        })
    }
~~~

Replace it with:

~~~rust
            .collect();
        Ok(Strings { pointers, owned })
    }
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
fn plan(spec: &Spec) -> io::Result<Vec<Step>> {
    let path = spec
        .command
        .first()
        .ok_or_else(|| io::Error::other("no command"))?;
    let mut steps = vec![
~~~

Replace it with:

~~~rust
fn plan(spec: &Spec) -> io::Result<Vec<Step>> {
    let program = spec
        .command
        .first()
        .ok_or_else(|| io::Error::other("no command"))?;
    // A shell would look through PATH. There's no shell here, and the child may not build paths.
    let path = spec.env.iter().find_map(|v| v.strip_prefix("PATH="));
    let places = match path {
        Some(path) if !program.contains('/') => path.split(':').collect(),
        _ => vec![],
    };
    let mut programs = places
        .iter()
        .map(|place| c_string(&format!("{place}/{program}")))
        .collect::<io::Result<Vec<_>>>()?;
    if programs.is_empty() {
        programs.push(c_string(program)?);
    }
    let mut steps = vec![
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
    ];
    steps.extend(root::steps(&spec.root)?.into_iter().map(Step::Fs));
    steps.push(Step::Exec(
        c_string(path)?,
        Strings::new(&spec.command)?,
~~~

Replace it with:

~~~rust
    ];
    steps.extend(
        root::steps(&spec.root, &spec.volumes)?
            .into_iter()
            .map(Step::Fs),
    );
    steps.push(Step::Enter(c_string(&spec.directory)?));
    steps.push(Step::Exec(
        programs,
        Strings::new(&spec.command)?,
~~~

<!-- edit: runbox/src/start.rs -->
~~~rust
                stops.read_exact(&mut about)?;
                let signal = u32::from_ne_bytes(about[..4].try_into().unwrap());
                self.signal(signal as c_int)?;
                deadline.get_or_insert(Instant::now() + grace);
~~~

Replace it with:

~~~rust
                stops.read_exact(&mut about)?;
                let [signal, _, code] =
                    [0, 4, 8].map(|at| i32::from_ne_bytes(about[at..at + 4].try_into().unwrap()));
                // Ctrl-C comes from the terminal, and it has told the program already. Many
                // programs take a second one for "at once, and never mind the data".
                if code != libc::SI_KERNEL {
                    self.signal(signal)?;
                }
                deadline.get_or_insert(Instant::now() + grace);
~~~

- `Exec` has a list of files now. `redis-server` isn't a path, and somebody has to look for it in `PATH`. A shell would, but there's no shell. The child would, but it may not allocate. So the parent writes down every place it could be, and the child tries them one after the other.
- `Spec::new` fills in what most containers want. More fields will come, and the old tests needn't know.
- We'll come back to `SI_KERNEL`.

<!-- edit: runbox/src/lib.rs -->
~~~rust
pub mod root;
pub mod start;
~~~

Replace it with:

~~~rust
pub mod root;
pub mod stack;
pub mod start;
~~~

<!-- edit: runbox/src/registry.rs -->
~~~rust
use std::cell::RefCell;
use std::io::{self, Read};
~~~

Replace it with:

~~~rust
use std::cell::RefCell;
use std::fmt;
use std::io::{self, Read};
~~~

<!-- edit: runbox/src/registry.rs -->
~~~rust
    Digest(Digest),
}
~~~

Replace it with:

~~~rust
    Digest(Digest),
}

impl fmt::Display for Name {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match &self.version {
            Version::Tag(tag) => write!(f, "{}/{}:{tag}", self.host, self.repository),
            Version::Digest(digest) => write!(f, "{}/{}@{digest}", self.host, self.repository),
        }
    }
}
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust
};
use crate::sys;
~~~

Replace it with:

~~~rust
};
use crate::stack::Stack;
use crate::sys;
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust
/// layers/<digest>/       a layer, unpacked. This is the digest of the plain archive
/// ```
~~~

Replace it with:

~~~rust
/// layers/<digest>/       a layer, unpacked. This is the digest of the plain archive
/// names/<digest>         what a tag stood for when we last asked. The digest is of its name
/// containers/            see `Stack`
/// ```
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust
    pub layers: Vec<PathBuf>,
}
~~~

Replace it with:

~~~rust
    pub layers: Vec<PathBuf>,
}

impl Config {
    /// The entrypoint is the program, and the command its arguments, unless somebody has better
    /// ones. Many images have only one of the two.
    pub fn command(&self, arguments: &[String]) -> Vec<String> {
        let mut command = self.entrypoint.clone().unwrap_or_default();
        if arguments.is_empty() {
            command.extend(self.cmd.clone().unwrap_or_default());
        } else {
            command.extend_from_slice(arguments);
        }
        command
    }
}
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust
        DirBuilder::new().recursive(true).mode(0o700).create(root)?;
        for directory in ["blobs", "layers"] {
            fs::create_dir_all(root.join(directory))?;
~~~

Replace it with:

~~~rust
        DirBuilder::new().recursive(true).mode(0o700).create(root)?;
        for directory in ["blobs", "layers", "names"] {
            fs::create_dir_all(root.join(directory))?;
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust

    /// Downloads what's missing of an image. `say` is told about each step.
    pub fn pull(&self, name: &Name, mut say: impl FnMut(&str)) -> io::Result<Image> {
~~~

Replace it with:

~~~rust

    /// The image that a name stood for when it was last pulled. Pulls it only if it's new.
    pub fn get(&self, name: &Name, say: impl FnMut(&str)) -> io::Result<Image> {
        let known = match &name.version {
            Version::Tag(_) => fs::read_to_string(self.name_path(name)).ok(),
            Version::Digest(_) => None,
        };
        let mut name = name.clone();
        if let Some(digest) = known {
            name.version = Version::Digest(digest.parse().map_err(io::Error::other)?);
        }
        self.pull(&name, say)
    }

    /// A new top layer for a container of this image. It's gone when the result is dropped.
    pub fn stack(&self, image: &Image) -> io::Result<Stack> {
        let names = image.layers.iter().filter_map(|l| l.file_name()?.to_str());
        Stack::new(&self.root, &names.collect::<Vec<_>>())
    }

    /// Downloads what's missing of an image. `say` is told about each layer that's new.
    pub fn pull(&self, name: &Name, mut say: impl FnMut(&str)) -> io::Result<Image> {
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust
        };
        say(&digest.to_string());
        let manifest = match json(&self.manifest(&registry, &digest)?)? {
~~~

Replace it with:

~~~rust
        };
        let manifest = match json(&self.manifest(&registry, &digest)?)? {
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust
            let id: Digest = id.parse().map_err(io::Error::other)?;
            say(&format!("layer {}, {} bytes", &id.hex()[..12], layer.size));
            let path = self.layer(&registry, layer, &id)?;
            layers.push(path);
        }
~~~

Replace it with:

~~~rust
            let id: Digest = id.parse().map_err(io::Error::other)?;
            if !self.layer_path(&id).exists() {
                say(&format!("layer {}, {} bytes", &id.hex()[..12], layer.size));
            }
            let path = self.layer(&registry, layer, &id)?;
            layers.push(path);
        }
        if let Version::Tag(_) = name.version {
            self.save(&self.name_path(name), digest.to_string().as_bytes())?;
        }
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust
        let digest = Digest::of(bytes);
        let done = self.blob_path(&digest);
        let part = done.with_extension("part");
~~~

Replace it with:

~~~rust
        let digest = Digest::of(bytes);
        self.save(&self.blob_path(&digest), bytes)?;
        Ok(digest)
    }

    fn save(&self, done: &Path, bytes: &[u8]) -> io::Result<()> {
        let part = done.with_extension("part");
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust
        file.sync_all()?;
        fs::rename(part, done)?;
        Ok(digest)
    }
~~~

Replace it with:

~~~rust
        file.sync_all()?;
        fs::rename(part, done)
    }

    fn name_path(&self, name: &Name) -> PathBuf {
        let digest = Digest::of(name.to_string().as_bytes());
        self.root.join("names").join(digest.hex())
    }

    fn layer_path(&self, id: &Digest) -> PathBuf {
        self.root.join("layers").join(id.hex())
    }
~~~

<!-- edit: runbox/src/store.rs -->
~~~rust
    fn layer(&self, registry: &Registry, layer: &Descriptor, id: &Digest) -> io::Result<PathBuf> {
        let done = self.root.join("layers").join(id.hex());
        if done.exists() {
~~~

Replace it with:

~~~rust
    fn layer(&self, registry: &Registry, layer: &Descriptor, id: &Digest) -> io::Result<PathBuf> {
        let done = self.layer_path(id);
        if done.exists() {
~~~

`get` asks the registry only if we've never seen the name. That's convenient: it's fast, and works without a network. It also means that `alpine:3.22` can be one thing on your machine and another on your colleague's. `rb pull` asks again. Docker does the same, and it's behind many a "but it works here".

<!-- file: runbox/src/main.rs -->
~~~rust
//! rb: run a program in a container.

use std::env;
use std::fs::File;
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};
use std::process::exit;
use std::time::Duration;

use runbox::limit::{Limits, Usage, bytes};
use runbox::root::Root;
use runbox::start::{End, Spec, exit_code, start};
use runbox::store::Store;
use runbox::sys;
use runbox::unpack::{Most, Unpacked, unpack};

/// How long a program has to end by itself after it's asked to.
const GRACE: Duration = Duration::from_secs(10);

/// The biggest layer we'll unpack.
const MOST: Most = Most {
    bytes: 20 << 30,
    entries: 1_000_000,
};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if let [verb, layer, target] = &args[..]
        && verb == "unpack"
    {
        unpack_layer(layer, target);
    }
    if let [verb, name] = &args[..]
        && verb == "pull"
    {
        pull(name);
    }
    let Some(options) = parse(&args) else {
        eprintln!("usage: rb pull IMAGE");
        eprintln!("       rb unpack LAYER DIRECTORY");
        eprintln!("       rb run [OPTION...] IMAGE [PROGRAM [ARGUMENT...]]");
        eprintln!("       rb run [OPTION...] ./DIRECTORY PROGRAM [ARGUMENT...]");
        eprintln!("options: --memory SIZE, --cpus N, --pids N, --usage, --volume DIRECTORY:PATH");
        exit(2)
    };
    // `exit` drops nothing. So everything that has to be cleaned up is gone before it.
    match run(&options) {
        Ok(end) => {
            if let Some(usage) = &end.usage {
                explain(usage, &options.limits, options.usage);
            }
            exit(exit_code(end.status))
        }
        Err(e) => {
            eprintln!("rb: {e}");
            exit(125) // not a code of the program's
        }
    }
}

fn pull(name: &str) -> ! {
    let pulled = name.parse().map_err(io::Error::other).and_then(|name| {
        let store = Store::open(&store_path()?, MOST)?;
        store.pull(&name, |step| eprintln!("{step}"))
    });
    match pulled {
        Ok(image) => {
            eprintln!("{}", image.digest);
            for layer in &image.layers {
                println!("{}", layer.display());
            }
            exit(0)
        }
        Err(e) => {
            eprintln!("rb: {name}: {e}");
            exit(1)
        }
    }
}

fn store_path() -> io::Result<PathBuf> {
    if let Some(path) = env::var_os("RB_STORE") {
        return Ok(path.into());
    }
    let home =
        env::home_dir().ok_or_else(|| io::Error::other("no home directory, and no RB_STORE"))?;
    Ok(home.join(".local/share/runbox"))
}

fn unpack_layer(layer: &str, target: &str) -> ! {
    let done =
        File::open(layer).and_then(|file| unpack(BufReader::new(file), target.as_ref(), &MOST));
    match done {
        Ok(Unpacked {
            entries,
            bytes,
            skipped,
        }) => {
            println!("{entries} entries, {bytes} bytes of files, {skipped} devices left out");
            exit(0)
        }
        Err(e) => {
            eprintln!("rb: {layer}: {e}");
            exit(1)
        }
    }
}

#[derive(Default)]
struct Options {
    limits: Limits,
    usage: bool,
    volumes: Vec<(PathBuf, String)>,
    /// An image's name, or a directory.
    from: String,
    command: Vec<String>,
}

fn parse(args: &[String]) -> Option<Options> {
    let mut args = args.iter();
    let mut options = Options::default();
    if args.next()? != "run" {
        return None;
    }
    let limits = &mut options.limits;
    options.from = loop {
        match args.next()?.as_str() {
            "--memory" => limits.memory = Some(bytes(args.next()?)?),
            "--cpus" => limits.cpus = Some(args.next()?.parse().ok().filter(|n| *n >= 0.01)?),
            "--pids" => limits.pids = Some(args.next()?.parse().ok()?),
            "--usage" => options.usage = true,
            "--volume" => {
                let (ours, theirs) = args.next()?.split_once(':')?;
                options.volumes.push((ours.into(), theirs.into()));
            }
            option if option.starts_with("--") => return None,
            from => break from.into(),
        }
    };
    options.command = args.cloned().collect();
    Some(options)
}

fn run(options: &Options) -> io::Result<End> {
    let mut spec = if options.from.starts_with(['.', '/']) {
        let mut spec = Spec::new(Path::new(&options.from), &[]);
        spec.command = options.command.clone();
        spec
    } else {
        from_image(&options.from, &options.command)?
    };
    spec.volumes = options.volumes.clone();
    spec.limits = options.limits.clone();
    spec.cgroups = env::var_os("RB_CGROUP").map(Into::into);
    // Before the start, or a signal could come too early to be passed on.
    let stops = sys::catch(&[libc::SIGTERM, libc::SIGINT])?;
    start(&spec)?.wait_or_stop(stops, GRACE)
}

/// Everything the image's maker has already decided.
fn from_image(name: &str, arguments: &[String]) -> io::Result<Spec> {
    let store = Store::open(&store_path()?, MOST)?;
    let image = store.get(&name.parse().map_err(io::Error::other)?, |step| {
        eprintln!("{step}")
    })?;
    let config = &image.config;
    if !matches!(
        config.user.as_str(),
        "" | "0" | "root" | "0:0" | "root:root"
    ) {
        let user = &config.user;
        eprintln!("rb: the image wants to run as {user}, but there's only root in here");
    }
    let mut spec = Spec::new(Root::Stack(store.stack(&image)?), &[]);
    spec.command = config.command(arguments);
    // Ours are only for what the image doesn't say.
    let mut ours = std::mem::replace(&mut spec.env, config.env.clone());
    ours.push("HOME=/root".into());
    for variable in ours {
        let (name, _) = variable.split_once('=').expect("we wrote it");
        if !spec.env.iter().any(|v| v.split('=').next() == Some(name)) {
            spec.env.push(variable);
        }
    }
    if !config.working_dir.is_empty() {
        spec.directory = config.working_dir.clone();
    }
    Ok(spec)
}

/// Says what the exit code can't.
fn explain(usage: &Usage, limits: &Limits, everything: bool) {
    const MB: f64 = 1048576.0;
    if let (1.., Some(memory)) = (usage.oom_killed, limits.memory) {
        eprintln!(
            "rb: killed: it needed more than its {} MB of memory",
            memory as f64 / MB
        );
    }
    if everything {
        let Usage {
            cpu,
            memory_peak,
            throttled,
            throttled_time,
            forks_refused,
            ..
        } = usage;
        eprintln!(
            "rb: {cpu:.2?} of processor time, {:.1} MB of memory at most",
            *memory_peak as f64 / MB
        );
        eprintln!(
            "rb: made to wait {throttled} times, for {throttled_time:.2?}; {forks_refused} forks refused"
        );
    }
}
~~~

A name that starts with `.` or `/` is a directory, and all others are images. So it's `./rootfs` from now on, and not `rootfs`.

The layers in your store were unpacked by the old program, with the marks as plain files. Remove them. The downloads can stay:

~~~bash
cd ~/switchyard-runtime; cargo build --manifest-path runbox/Cargo.toml
rb=$PWD/runbox/target/debug/rb; store=~/.local/share/runbox
chmod -R u+rwX $store/layers; rm -rf $store/layers

lab/scope.sh $rb run alpine:3.22 sh -c 'echo surprise > /etc/motd; cat /etc/motd'
lab/scope.sh $rb run alpine:3.22 sh -c 'head -1 /etc/motd; pwd; env'
~~~

<!-- run: cargo build --manifest-path runbox/Cargo.toml -->

~~~text
surprise
Welcome to Alpine!
/
SHLVL=1
HOME=/root
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
PWD=/
~~~

The surprise is gone. And something that should stay goes into a volume:

~~~bash
mkdir /tmp/l06/data
lab/scope.sh $rb run --volume /tmp/l06/data:/data alpine:3.22 sh -c 'echo kept > /data/note'
cat /tmp/l06/data/note
~~~

~~~text
kept
~~~

### Step 5: Run something real

~~~bash
lab/scope.sh $rb run redis:7-alpine; echo "exit $?"
~~~

~~~text
chown: .: Invalid argument
exit 1
~~~

This isn't a mistake in your code. The image starts with a script. It gives its files to a user called `redis`, and then becomes that user. In your container there's exactly one user, because you were only allowed to map yourself. For the kernel, the number 999 doesn't exist here: "invalid argument". Docker without root needs a helper program with root's powers for that, and a range of user IDs that the administrator has set aside for you.

The script only does this for the plain name `redis-server`. Give it the path:

~~~bash
lab/scope.sh $rb run redis:7-alpine /usr/local/bin/redis-server --save ''
~~~

Wait until it's ready, and press Ctrl-C:

~~~text
1:M 25 Dec 2026 20:17:06.669 * Ready to accept connections tcp
^C
1:signal-handler (1798229828) Received SIGINT scheduling shutdown...
1:M 25 Dec 2026 20:17:08.684 # Redis is now ready to exit, bye bye...
~~~

A server that other people wrote, from an image that other people built, in your container.

**The first time, it looked different.** With the runtime as it was after lesson 05, Ctrl-C did this:

~~~text
^C
1:signal-handler (1798229736) Received SIGINT scheduling shutdown...
1:signal-handler (1798229736) You insist... exiting now.
~~~

"You insist"? I'd pressed it once. But a terminal sends Ctrl-C to *every* process in the foreground. Redis got one from the terminal. `rb` got one as well, and passed it on, as we'd taught it in lesson 01. Redis takes the second as "stop now, and never mind the data". Eight tests for starting and ending had found nothing wrong, because no test had a terminal. The kernel notes down where a signal came from, so `rb` can tell the difference: `SI_KERNEL` is the terminal, and somebody's `kill` is not.

### Step 6: Test it

Two test programs write archives by hand now, so those functions move to a place of their own:

<!-- file: runbox/tests/common/layer.rs -->
~~~rust
//! Layers, written by hand.

/// One entry, with a header that we can fill in as we like.
pub fn entry(kind: u8, path: &str, link: &str, contents: &[u8]) -> Vec<u8> {
    let mut block = vec![0; 512];
    let mut set = |at: usize, value: &[u8]| block[at..at + value.len()].copy_from_slice(value);
    set(0, path.as_bytes());
    set(100, b"0000755\0");
    set(124, format!("{:011o}\0", contents.len()).as_bytes());
    set(148, b"        ");
    set(156, &[kind]);
    set(157, link.as_bytes());
    set(257, b"ustar\x0000");
    sign(&mut block);
    block.extend(contents);
    block.resize(block.len().next_multiple_of(512), 0);
    block
}

pub fn sign(header: &mut [u8]) {
    header[148..156].fill(b' ');
    let sum: u32 = header[..512].iter().map(|b| *b as u32).sum();
    header[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
}

pub fn archive(entries: &[Vec<u8>]) -> Vec<u8> {
    let mut archive = entries.concat();
    archive.extend([0; 1024]);
    archive
}
~~~

<!-- edit: runbox/tests/common/mod.rs -->
~~~rust

pub mod registry;
~~~

Replace it with:

~~~rust

pub mod layer;
pub mod registry;
~~~

<!-- edit: runbox/tests/common/mod.rs -->
~~~rust
    let root = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{program}-{name}"));
    let _ = std::fs::remove_dir_all(&root);
    let made = Command::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../lab/rootfs.sh"))
        .arg(&root)
        .args(PROGRAMS)
        .status();
    assert!(made.unwrap().success());
    root
}
~~~

Replace it with:

~~~rust
    let root = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{program}-{name}"));
    make_root(&root);
    root
}

pub fn make_root(root: &Path) {
    let _ = std::fs::remove_dir_all(root);
    let made = Command::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../lab/rootfs.sh"))
        .arg(root)
        .args(PROGRAMS)
        .status();
    assert!(made.unwrap().success());
}
~~~

<!-- edit: runbox/tests/common/registry.rs -->
~~~rust
    let files = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/common");
    let tar = Command::new("tar")
        .args(["-cC", files, "--transform", "s/mod.rs/hello/", "mod.rs"])
        .output()
        .unwrap();
    assert!(tar.status.success(), "{tar:?}");
~~~

Replace it with:

~~~rust
    let files = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/common");
    image_of(
        &["-cC", files, "--transform", "s/mod.rs/hello/", "mod.rs"],
        change,
    )
}

/// The same, with the files that `tar` puts into an archive with these arguments.
pub fn image_of(tar: &[&str], change: impl Fn(&mut Value, &mut Value)) -> Image {
    let tar = Command::new("tar").args(tar).output().unwrap();
    assert!(tar.status.success(), "{tar:?}");
~~~

<!-- edit: runbox/tests/unpack.rs -->
~~~rust
//! Layers as they should be, and layers as an attacker would write them.
~~~

Replace it with:

~~~rust
//! Layers as they should be, and layers as an attacker would write them.

mod common;
~~~

<!-- edit: runbox/tests/unpack.rs -->
~~~rust

use flate2::Compression;
~~~

Replace it with:

~~~rust

use common::layer::{archive, entry, sign};
use flate2::Compression;
~~~

<!-- edit: runbox/tests/unpack.rs -->
~~~rust
        .status();
}

/// One entry, with a header that we can fill in as we like.
fn entry(kind: u8, path: &str, link: &str, contents: &[u8]) -> Vec<u8> {
    let mut block = vec![0; 512];
    let mut set = |at: usize, value: &[u8]| block[at..at + value.len()].copy_from_slice(value);
    set(0, path.as_bytes());
    set(100, b"0000755\0");
    set(124, format!("{:011o}\0", contents.len()).as_bytes());
    set(148, b"        ");
    set(156, &[kind]);
    set(157, link.as_bytes());
    set(257, b"ustar\x0000");
    sign(&mut block);
    block.extend(contents);
    block.resize(block.len().next_multiple_of(512), 0);
    block
}

fn sign(header: &mut [u8]) {
    header[148..156].fill(b' ');
    let sum: u32 = header[..512].iter().map(|b| *b as u32).sum();
    header[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
}

fn archive(entries: &[Vec<u8>]) -> Vec<u8> {
    let mut archive = entries.concat();
    archive.extend([0; 1024]);
    archive
}
~~~

Replace it with:

~~~rust
        .status();
}
~~~

<!-- edit: runbox/tests/unpack.rs -->
~~~rust
    writable(&place); // or `cargo clean` couldn't remove the closed directories
}
~~~

Replace it with:

~~~rust
    writable(&place); // or `cargo clean` couldn't remove the closed directories
}

#[test]
fn a_whiteout_stays_inside_and_hides_one_name() {
    for name in ["..", ".", "", "a/..", ".wh..opq/../x"] {
        let bad = format!("d/.wh.{name}");
        let (root, result) = attack("whiteout", &[entry(b'0', &bad, "", b"")]);
        let made = fs::read_dir(root.join("d")).map_or(0, |d| d.count());
        assert!(
            result.is_err() && made == 0,
            "{bad}: {result:?}, {made} made"
        );
    }
    for marker in [".wh.secret", ".wh..wh..opq"] {
        let link = entry(b'2', "out", &victim("whiteout-link"), b"");
        let marker = entry(b'0', &format!("out/{marker}"), "", b"");
        let (_, result) = attack("whiteout-link", &[link, marker]);
        assert!(result.is_err());
    }
}
~~~

<!-- edit: runbox/tests/limit.rs -->
~~~rust

use runbox::limit::Limits;
use runbox::start::{Spec, start};
~~~

Replace it with:

~~~rust

use runbox::start::{Spec, start};
~~~

<!-- edit: runbox/tests/limit.rs -->
~~~rust
fn letting_go_of_a_container_ends_it() {
    let spec = Spec {
        root: common::root().into(),
        command: vec!["/bin/sleep".into(), "60".into()],
        hostname: "box".into(),
        env: vec![],
        cgroups: Some(cgroups()),
        limits: Limits {
            pids: Some(78),
            ..Limits::default()
        },
    };
    let running = start(&spec).unwrap();
~~~

Replace it with:

~~~rust
fn letting_go_of_a_container_ends_it() {
    let mut spec = Spec::new(common::root(), &["/bin/sleep", "60"]);
    spec.cgroups = Some(cgroups());
    spec.limits.pids = Some(78);
    let running = start(&spec).unwrap();
~~~

<!-- edit: runbox/tests/start.rs -->
~~~rust
use std::alloc::{GlobalAlloc, Layout, System};
use std::io::Read;
use std::os::unix::process::CommandExt;
~~~

Replace it with:

~~~rust
use std::alloc::{GlobalAlloc, Layout, System};
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::process::CommandExt;
~~~

<!-- edit: runbox/tests/start.rs -->
~~~rust

use runbox::limit::Limits;
use runbox::start::{Spec, exit_code, start};
~~~

Replace it with:

~~~rust

use runbox::start::{Spec, exit_code, start};
~~~

<!-- edit: runbox/tests/start.rs -->
~~~rust
fn nothing_is_allocated_before_the_program_takes_over() {
    let mut spec = Spec {
        root: common::root().into(),
        command: vec!["/bin/true".into()],
        hostname: "box".into(),
        env: vec![],
        cgroups: None,
        limits: Limits::default(),
    };
    let running = start(&spec).unwrap();
~~~

Replace it with:

~~~rust
fn nothing_is_allocated_before_the_program_takes_over() {
    let mut spec = Spec::new(common::root(), &["true"]);
    let running = start(&spec).unwrap();
~~~

<!-- edit: runbox/tests/start.rs -->
~~~rust
        "a failed step must be reported, not allocated for"
    );
}
~~~

Replace it with:

~~~rust
        "a failed step must be reported, not allocated for"
    );
}

/// Starts a program that ends with 3 at SIGINT, tells us about a SIGINT with this origin, and
/// returns how the program ended.
fn told_of_sigint(origin: i32) -> i32 {
    let script = "trap 'exit 3' INT; for i in 1 2 3 4 5; do sleep 0.1; done";
    let running = start(&Spec::new(common::root(), &["sh", "-c", script])).unwrap();
    // The way the kernel writes it down: the signal, an error number, the origin, and more.
    let mut record = vec![0; size_of::<libc::signalfd_siginfo>()];
    record[..4].copy_from_slice(&libc::SIGINT.to_ne_bytes());
    record[8..12].copy_from_slice(&origin.to_ne_bytes());
    let (stops, mut tell) = std::io::pipe().unwrap();
    std::thread::sleep(Duration::from_millis(200)); // it has to set its trap first
    tell.write_all(&record).unwrap();
    let stops = File::from(OwnedFd::from(stops));
    let end = running.wait_or_stop(stops, Duration::from_secs(10));
    exit_code(end.unwrap().status)
}

#[test]
fn a_signal_from_the_terminal_is_not_passed_on() {
    assert_eq!(
        told_of_sigint(libc::SI_USER),
        3,
        "somebody's `kill` has to be passed on"
    );
    assert_eq!(
        told_of_sigint(libc::SI_KERNEL),
        0,
        "the program has had this one already"
    );
}
~~~

My first test for Ctrl-C used a real terminal, and a shell that counted. It passed. It also passed with the bug: the two signals came so close together that the shell saw one. This one writes the record that the kernel would write, and nothing depends on time any more. **A test you haven't seen fail is a guess.**

<!-- file: runbox/tests/stack.rs -->
~~~rust
//! Layers on top of each other, and what containers do and don't share.

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use common::layer::{archive, entry};
use common::registry::{image_of, serve};
use runbox::root::Root;
use runbox::stack::Stack;
use runbox::start::{Spec, exit_code, start};
use runbox::store::remove_tree;
use runbox::unpack::{Most, unpack};

/// A store with one layer, `base`, that has a few programs in it.
fn store(name: &str) -> PathBuf {
    let store = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("stack-{name}"));
    remove_tree(&store).unwrap();
    fs::create_dir_all(store.join("layers")).unwrap();
    common::make_root(&store.join("layers/base"));
    store
}

/// Runs a script on these layers, and returns what it writes to /out/result.
fn sh(store: &Path, layers: &[&str], script: &str) -> String {
    let out = store.join("out");
    fs::create_dir_all(&out).unwrap();
    let root = Root::Stack(Stack::new(store, layers).unwrap());
    let script = format!("({script}) > /out/result 2>&1");
    let mut spec = Spec::new(root, &["sh", "-c", &script]);
    spec.volumes = vec![(out.clone(), "/out".into())];
    let end = start(&spec).unwrap().wait().unwrap();
    assert_eq!(exit_code(end.status), 0);
    fs::read_to_string(out.join("result")).unwrap()
}

fn containers(store: &Path) -> usize {
    fs::read_dir(store.join("containers")).unwrap().count()
}

/// Paths, with the contents if it's a file.
type Files = BTreeMap<String, Option<String>>;

/// What layers mean, without overlayfs: change the files one layer after the other.
fn put(files: &mut Files, path: &str, contents: Option<&str>) {
    if let Some((parent, _)) = path.rsplit_once('/') {
        put(files, parent, None);
    }
    let was_directory = files.get(path) == Some(&None);
    if contents.is_some() || !was_directory {
        remove(files, path);
        files.insert(path.into(), contents.map(Into::into));
    }
}

fn remove(files: &mut Files, path: &str) {
    files.remove(path);
    files.retain(|other, _| !other.starts_with(&format!("{path}/")));
}

#[test]
fn layers_mean_what_the_model_says() {
    let store = store("model");
    let mut state = 7_u64;
    let mut dice = |sides: u64| {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (state >> 33) % sides
    };
    for case in 0..60 {
        let mut files = Files::new();
        put(&mut files, "t", None);
        let mut names = vec!["base".to_string()];
        for layer in 0..4 {
            // First what goes, for the model. The archive has everything in any order.
            let (mut gone, mut new) = (BTreeSet::new(), Files::new());
            for top in ["t/a", "t/b", "t/c"] {
                if dice(3) == 0 {
                    gone.insert(top.to_string());
                }
                match dice(4) {
                    0 => put(&mut new, top, Some(&format!("{layer}"))),
                    1 | 2 => {
                        if dice(2) == 0 {
                            put(&mut new, top, None);
                        }
                        for name in ["x", "y"] {
                            let path = format!("{top}/{name}");
                            match dice(4) {
                                0 => put(&mut new, &path, Some(&format!("{layer}{name}"))),
                                1 => put(&mut new, &path, None),
                                2 => drop(gone.insert(path)),
                                _ => {}
                            }
                        }
                        if dice(4) == 0 {
                            gone.insert(format!("{top}/.wh..opq"));
                        }
                    }
                    _ => {}
                }
            }
            let mut entries = Vec::new();
            for path in &gone {
                let (parent, name) = path.rsplit_once('/').unwrap();
                put(&mut files, parent, None);
                match name {
                    ".wh..opq" => files.retain(|p, _| !p.starts_with(&format!("{parent}/"))),
                    _ => remove(&mut files, path),
                }
                entries.push(entry(b'0', &format!("{parent}/.wh.{name}"), "", b""));
            }
            for path in gone.iter().filter(|path| !path.ends_with(".opq")) {
                // `a/.wh.b` needs an `a`, even if the same layer hides the old one.
                put(&mut files, path.rsplit_once('/').unwrap().0, None);
            }
            for (path, contents) in &new {
                put(&mut files, path, contents.as_deref());
                entries.push(match contents {
                    Some(contents) => entry(b'0', path, "", contents.as_bytes()),
                    None => entry(b'5', path, "", b""),
                });
            }
            for i in (1..entries.len()).rev() {
                entries.swap(i, dice(i as u64 + 1) as usize);
            }
            let name = format!("{case}-{layer}");
            let most = Most {
                bytes: 1000,
                entries: 100,
            };
            unpack(
                &archive(&entries)[..],
                &store.join("layers").join(&name),
                &most,
            )
            .unwrap();
            names.push(name);
        }
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let script = "cd /; for f in t t/* t/*/*; do
            if [ -d $f ]; then echo $f; elif [ -f $f ]; then echo $f=$(cat $f); fi; done";
        let mut seen: Vec<String> = sh(&store, &names, script).lines().map(Into::into).collect();
        seen.sort();
        let mut expected: Vec<String> = files
            .iter()
            .map(|(path, contents)| match contents {
                Some(contents) => format!("{path}={contents}"),
                None => path.clone(),
            })
            .collect();
        expected.sort();
        assert_eq!(seen, expected, "case {case}");
    }
}

#[test]
fn containers_share_layers_and_not_changes() {
    let store = store("changes");
    let hello = store.join("layers/base/hello");
    fs::write(&hello, "from the image\n").unwrap();
    let write = "cat /hello; echo changed > /hello; echo new > /new; cat /hello";
    assert_eq!(sh(&store, &["base"], write), "from the image\nchanged\n");
    assert_eq!(
        sh(&store, &["base"], "cat /hello; ls /new || true")
            .lines()
            .next(),
        Some("from the image")
    );
    assert_eq!(fs::read_to_string(hello).unwrap(), "from the image\n");
    assert!(!store.join("layers/base/new").exists());
    assert_eq!(containers(&store), 0, "their top layers are gone");
}

#[test]
fn a_volume_stays() {
    let store = store("volume");
    sh(&store, &["base"], "echo kept > /out/note");
    assert_eq!(sh(&store, &["base"], "cat /out/note"), "kept\n");
}

#[test]
fn a_volume_goes_where_the_container_says_not_where_a_link_leads() {
    let store = store("volume-link");
    let victim = store.join("victim");
    fs::create_dir(&victim).unwrap();
    std::os::unix::fs::symlink(&victim, store.join("layers/base/out")).unwrap();
    let root = Root::Stack(Stack::new(&store, &["base"]).unwrap());
    let mut spec = Spec::new(root, &["true"]);
    spec.volumes = vec![(store.join("layers"), "/out".into())];
    let error = start(&spec).err().unwrap().to_string();
    assert!(error.contains("No such file"), "{error}");
}

#[test]
fn leftovers_go_and_the_living_stay() {
    let store = store("sweep");
    let living = Stack::new(&store, &["base"]).unwrap();
    // As if its `rb` had been killed: the directory is there, and nobody holds its lock.
    fs::create_dir_all(store.join("containers/dead/work/work")).unwrap();
    let next = Stack::new(&store, &["base"]).unwrap();
    assert!(!store.join("containers/dead").exists());
    assert_eq!(containers(&store), 2);
    drop((living, next));
    assert_eq!(containers(&store), 0);
}

#[test]
fn too_many_layers_are_an_error_that_says_so() {
    let store = store("many");
    let name = "a".repeat(64);
    let error = Stack::new(&store, &vec![&name[..]; 70]).err().unwrap();
    assert!(error.to_string().contains("70 layers"), "{error}");
    assert_eq!(containers(&store), 0);
}

fn rb(store: &Path, arguments: &[&str]) -> Output {
    let mut rb = Command::new(env!("CARGO_BIN_EXE_rb"));
    rb.env("RB_STORE", store).arg("run").args(arguments);
    rb.output().unwrap()
}

#[test]
fn the_image_says_what_runs_and_how() {
    let files = common::fresh_root("image");
    let image = image_of(&["-cC", files.to_str().unwrap(), "."], |_, config| {
        config["config"] = serde_json::json!({
            "Env": ["GREETING=hi"],
            "Entrypoint": ["sh", "-c", "echo $GREETING $HOME $(pwd) $0 $1"],
            "Cmd": ["one"],
            "WorkingDir": "/etc",
        });
    });
    let (address, log) = serve(move |r| image.answer(r));
    let store = Path::new(env!("CARGO_TARGET_TMPDIR")).join("stack-image");
    remove_tree(&store).unwrap();
    let name = format!("{address}/app:v1");
    let out = rb(&store, &[&name]);
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "hi /root /etc one\n",
        "{out:?}"
    );
    let asked = log.lock().unwrap().len();
    let out = rb(&store, &[&name, "two", "three"]);
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "hi /root /etc two three\n"
    );
    assert_eq!(
        log.lock().unwrap().len(),
        asked,
        "a tag that we know is not asked for again"
    );
    assert_eq!(containers(&store), 0);
}

#[test]
fn a_killed_rb_leaves_nothing_that_the_next_one_cannot_remove() {
    let files = common::fresh_root("killed");
    let image = image_of(&["-cC", files.to_str().unwrap(), "."], |_, _| {});
    let (address, _) = serve(move |r| image.answer(r));
    let store = Path::new(env!("CARGO_TARGET_TMPDIR")).join("stack-killed");
    remove_tree(&store).unwrap();
    let name = format!("{address}/app:v1");
    let mut first = Command::new(env!("CARGO_BIN_EXE_rb"))
        .env("RB_STORE", &store)
        .args(["run", &name, "sh", "-c", "echo started; sleep 60"])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(first.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert_eq!(line, "started\n");
    first.kill().unwrap();
    first.wait().unwrap();
    assert_eq!(containers(&store), 1, "nobody could clean up");
    assert!(rb(&store, &[&name, "true"]).status.success());
    assert_eq!(containers(&store), 0);
}
~~~

~~~bash
lab/scope.sh cargo test --manifest-path runbox/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path runbox/Cargo.toml --check && cargo clippy --quiet --manifest-path runbox/Cargo.toml --all-targets -- -D warnings && lab/scope.sh cargo test --manifest-path runbox/Cargo.toml -->

`layers_mean_what_the_model_says` is the one to read. Its **model** is a map from paths to contents, and says what layers *mean*, in about 20 lines, without any overlayfs. Then it rolls dice: 60 images of four layers each, with files, directories and marks in any order. A container has to see what the model says. You'd have thought of a deleted file. Would you have thought of a layer that deletes a directory, brings it back, and deletes a file in it that only the old one had?

## Measure it

Start twenty, and look at what they cost:

~~~bash
export rb store; lab/scope.sh bash
for i in $(seq 20); do $rb run redis:7-alpine /usr/local/bin/redis-server --save '' > /dev/null & done; sleep 4
chmod u+rx $store/containers/*/work/work; du -sh $store/containers $store/layers
for p in $(pgrep -x redis-server); do cat /proc/$p/smaps_rollup; done |
  awk '/^Rss/ {r += $2} /^Pss:/ {p += $2} END {print r / 1024, p / 1024}'
kill $(jobs -p); wait; exit
~~~

`Rss` counts every page that a process uses. `Pss` divides a page by the number of processes that share it, so its sum is what's really used.

| Twenty Redis containers | On the reference machine |
|---|---|
| Disk, all top layers together | 404 KB |
| Disk, the shared layers | 40 MB |
| Memory, if you add up `Rss` | 183 MB |
| Memory, if you add up `Pss` | 67 MB |

You planned to save disk, and you've saved memory too. All twenty use the same file in the same layer, so the kernel has it in memory once. With twenty copies on the disk, it would have it twenty times.

Starting costs a little more than from a plain directory: 11 ms instead of 4, for `true` in the seven layers of Redis (the median of 60). What happens for each container that didn't happen before? `strace -f -r` shows you, with times.

## Break it

**Kill `rb` itself.** Start this, and while it sleeps, go to a second terminal:

~~~bash
lab/scope.sh $rb run alpine:3.22 sh -c 'echo lost > /note; sleep 60'
~~~

~~~bash
store=~/.local/share/runbox
pkill -KILL -f 'debug/rb run alpine'
cat $store/containers/*/upper/note
cd ~/switchyard-runtime; lab/scope.sh runbox/target/debug/rb run alpine:3.22 true
ls $store/containers | wc -l
~~~

~~~text
lost
0
~~~

The container died with its `rb` (lesson 01), its files stayed, and the next container cleaned up. Take the line with `sweep` out of `Stack::new` and do it again. How would you notice, on a server, after half a year?

**Turn the layers around.** In `Stack::new`, take `.rev()` away, and run the tests. Many real images would still start. Most files are in only one layer, so the order seldom matters, until an update is hidden by the version that it should replace.

Clean up with `rm -rf /tmp/l06`. If it says "permission denied", that's overlayfs's own directory in `work`: `chmod -R u+rwX /tmp/l06` first.

## What it can't do yet

- **It has one user.** Images that insist on another don't start, or need a trick like the one above.
- **Owners in layers are lost**, for the same reason.
- **It has no network.** Redis is ready to accept connections, and nobody can make one. That's lesson 07.
- **Volumes are always writable**, and only directories.

## Check it

- 61 tests pass, and `stack.rs` has eight of them.
- Redis starts from its image, and says goodbye when you press Ctrl-C.
- After that, `~/.local/share/runbox/containers` is empty.
- You can say what `rm` does in a container to a file from the image, and why the image doesn't get smaller if a later layer deletes something.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `mkdir` in the container says `I/O error`, after the same directory was deleted | `userxattr` is missing in the options. The mount works without it, but nothing can be marked as opaque |
| Files called `.wh.something` in a container | The layer was unpacked by the program from lesson 05. Remove `layers` |
| `401` for `library/rootfs` | It was meant to be a directory: `./rootfs` |
| `there's only root in here`, and then the program fails | The image wants another user. See Step 5 |
| A program in the container fails with `Invalid cross-device link` | It renames a directory from a lower layer, and overlayfs can't do that here. `mv` copies it instead. Not every program does |
| The disk is full of `containers` | They were killed, and no container has been started since |

Next: [Connect it](07-connect-it.md).

Read more: the kernel's own page on [overlayfs](https://docs.kernel.org/filesystems/overlayfs.html), and the part about whiteouts in the [image specification](https://github.com/opencontainers/image-spec/blob/main/layer.md#whiteouts).
