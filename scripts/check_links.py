#!/usr/bin/env python3
"""Check that every relative link in the repository's markdown resolves.

For each link [text](target) or image ![alt](target) outside code blocks,
where target is a relative path (not http:, mailto: and so on):
- the file or folder must exist;
- a #fragment must match a heading in the target markdown file (GitHub's
  rules: lowercase, punctuation dropped, spaces to hyphens, -1, -2 for repeats).

Usage: python3 scripts/check_links.py [FILE.md ...] [--external | --self-test]
With no files, every tracked .md file is checked, except site/ and the templates.

With --self-test, badly behaved local servers are asked instead of the
real web, so the check runs without leaving the machine.

With --external, the addresses that leave the repository are asked instead:
each one once, a few at a time, ten seconds each, one retry before it is
called gone. A site that refuses robots, or a server that answers 5xx
after the retry, is unknown, not gone, because we cannot know. CI does
not run this: other people's websites must not turn our build red.
"""

import re
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from functools import cache
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import SplitResult, unquote, urlsplit
from urllib.request import Request, urlopen
from urllib.robotparser import RobotFileParser

LINK = re.compile(r"!?\[(?:[^\[\]]|\[[^\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
FENCE = re.compile(r"^\s*(`{3,}|~{3,})")
HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
EXTERNAL = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
SKIP_DIRS = ("site/", "node_modules/", "scripts/templates/")  # templates hold placeholder links

EXTERNAL_WORKERS = 4   # a few at a time; more is rude to other people's sites
EXTERNAL_TIMEOUT = 10  # seconds to wait for any one answer
RETRY_PAUSE = 2        # a breath before the second and last ask
USER_AGENT = "Nicholas-Engineering-Blueprint link checker"


def prose_lines(path: Path):
    """Yield (line number, text) for lines outside fenced code blocks."""
    fence = None
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        m = FENCE.match(line)
        if fence:
            if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence):
                fence = None
            continue
        if m:
            fence = m.group(1)
            continue
        yield n, line


def slug(text: str) -> str:
    text = re.sub(r"<[^>]+>", "", text)  # inline HTML
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", text)  # links keep their text
    text = text.replace("`", "").lower()
    text = re.sub(r"[^\w\- ]", "", text)
    return text.replace(" ", "-")


@cache
def anchors(path: Path) -> frozenset[str]:
    seen: dict[str, int] = {}
    out = set()
    for _, line in prose_lines(path):
        m = HEADING.match(line)
        if not m:
            continue
        s = slug(m.group(2))
        n = seen.get(s, 0)
        seen[s] = n + 1
        out.add(s if n == 0 else f"{s}-{n}")
    for _, line in prose_lines(path):  # explicit <a id="..."> / name anchors
        out.update(re.findall(r'<a\s+(?:id|name)="([^"]+)"', line))
    return frozenset(out)


def strip_code_spans(line: str) -> str:
    return re.sub(r"(`+)(?:(?!\1).)+\1", "", line)


def check(path: Path) -> list[str]:
    problems = []
    for n, line in prose_lines(path):
        for m in LINK.finditer(strip_code_spans(line)):
            target = m.group(1)
            if EXTERNAL.match(target) or target.startswith("//"):
                continue
            file_part, _, fragment = target.partition("#")
            file_part = unquote(file_part)
            dest = (path.parent / file_part).resolve() if file_part else path.resolve()
            if not dest.exists():
                problems.append(f"{path}:{n}: {target}: no such file")
                continue
            if fragment and dest.is_file() and dest.suffix == ".md":
                if unquote(fragment).lower() not in anchors(dest):
                    problems.append(f"{path}:{n}: {target}: no heading #{fragment} in {dest.name}")
    return problems


def tracked_markdown() -> list[Path]:
    out = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "*.md"],
        capture_output=True, text=True, check=True,
    ).stdout.split()
    return [Path(p) for p in sorted(set(out)) if not p.startswith(SKIP_DIRS) and Path(p).is_file()]


def external_addresses(files: list[Path]) -> dict[str, tuple[Path, int]]:
    """Map each web address to the first place it appears.

    The fragment is dropped from the key, so an address written twice,
    once with a #fragment, is asked only once. A malformed address is
    kept: the report will say it cannot be asked.
    """
    out: dict[str, tuple[Path, int]] = {}
    for f in files:
        for n, line in prose_lines(f):
            for m in LINK.finditer(strip_code_spans(line)):
                target = m.group(1)
                if not target.lower().startswith(("http://", "https://")):
                    continue
                out.setdefault(target.partition("#")[0], (f, n))
    return out


_robots_cache: dict[str, RobotFileParser] = {}
_robots_lock = threading.Lock()


def read_robots(parts: SplitResult) -> RobotFileParser:
    """A site's robots.txt, or permissive rules when it cannot be read.

    Asked under our own name, like the pages: rules that turn away the
    client library's own name would read as the whole site refusing us.
    A robots.txt that turns us away with HTTP 401 or 403 forbids the whole
    site: it refuses robots. Anything else that goes wrong, a missing
    robots.txt above all, is treated as allowing us: a parser that was
    never fed refuses everything, which says more than we know.
    """
    rules = RobotFileParser()
    try:
        with urlopen(Request(f"{parts.scheme}://{parts.netloc}/robots.txt",
                             headers={"User-Agent": USER_AGENT}),
                     timeout=EXTERNAL_TIMEOUT) as page:
            rules.parse(page.read().decode("utf-8", "replace").splitlines())
    except HTTPError as failure:
        if failure.code in (401, 403):
            rules.disallow_all = True
        else:
            rules.allow_all = True
    except (ValueError, HTTPException, OSError):
        # a rules file we cannot read says nothing; asking the address will
        # say the same thing
        rules.allow_all = True
    return rules


def robots_for(url: str) -> RobotFileParser:
    """The rules of the site the address lives on, read once per site.

    Two workers meeting a new site at the same time may both read its
    robots.txt; the first answer is kept. One extra read of a rules file
    costs less than every worker waiting for one lock.
    """
    try:
        parts = urlsplit(url)
    except ValueError:  # no site can be named: the ask itself will fail
        rules = RobotFileParser()
        rules.allow_all = True
        return rules
    with _robots_lock:
        cached = _robots_cache.get(parts.netloc)
    if cached is not None:
        return cached
    rules = read_robots(parts)
    with _robots_lock:
        return _robots_cache.setdefault(parts.netloc, rules)


def status(url: str, method: str):
    """Ask once.

    Returns the HTTP status, None when nothing answered, or a reason
    why the address cannot be asked at all: a malformed address is not
    a network failure, and asking again changes nothing.
    """
    try:
        request = Request(url, method=method, headers={"User-Agent": USER_AGENT})
        with urlopen(request, timeout=EXTERNAL_TIMEOUT) as page:
            return page.status
    except HTTPError as failure:
        return failure.code
    # OSError before HTTPException: a dropped connection (RemoteDisconnected
    # is both) is the network failing, so it belongs with the second try,
    # not with the malformed addresses.
    except OSError:
        return None
    except (ValueError, HTTPException) as failure:
        return f"cannot be asked: {failure}"


def ask(url: str) -> tuple[str, str]:
    """Say ok, gone, or unknown, and why.

    The address is asked twice before it is called gone: first a HEAD,
    then, after a pause, a GET, because some sites ignore one and answer
    the other. A site that refuses robots is unknown, not gone, because
    we cannot know. So is a 5xx after both asks: it says the server is
    in trouble, not that the page is missing.
    """
    if not robots_for(url).can_fetch(USER_AGENT, url):
        return "unknown", "refuses robots (robots.txt)"
    code = None
    for attempt, method in enumerate(("HEAD", "GET")):
        if attempt:
            time.sleep(RETRY_PAUSE)
        code = status(url, method)
        if isinstance(code, str):  # the address is malformed, not the network
            return "gone", code
        if code is None:  # the network failed, not the page
            continue
        if code < 400:
            return "ok", f"HTTP {code}"
        if code in (401, 403):  # the site refuses robots
            return "unknown", f"refuses robots (HTTP {code})"
    if code == 429:  # it told us to go away twice: we cannot know
        return "unknown", "refuses robots (HTTP 429)"
    if code is not None and code >= 500:  # its trouble, not a missing page
        return "unknown", f"server in trouble (HTTP {code})"
    return ("gone", f"HTTP {code}") if code is not None else ("gone", "no answer, twice")


def check_external(files: list[Path]) -> tuple[list[str], list[str], int]:
    """Ask every address once, a few at a time.

    Returns (gone, unknown, how many addresses were asked). Each line says
    where the address first appears, and what happened when we asked.
    """
    addresses = external_addresses(files)
    gone: list[str] = []
    unknown: list[str] = []
    with ThreadPoolExecutor(max_workers=EXTERNAL_WORKERS) as pool:
        for url, (verdict, reason) in zip(addresses, pool.map(ask, addresses)):
            path, n = addresses[url]
            if verdict == "gone":
                gone.append(f"{path}:{n}: {url}: {reason}")
            elif verdict == "unknown":
                unknown.append(f"{path}:{n}: {url}: unknown, {reason}")
    return gone, unknown, len(addresses)


def self_test() -> int:
    """Ask badly behaved local servers, and check the answers.

    Each server plays a part the real web plays without warning, and
    every part is played on a loopback port: the checks run without
    leaving the machine.
    """

    class Probe(BaseHTTPRequestHandler):
        """A small site that plays one badly behaved part."""

        def do_HEAD(self):
            self.answer("HEAD")

        def do_GET(self):
            self.answer("GET")

        def answer(self, method):
            if self.path == "/robots.txt":
                self.reply(200, b"User-agent: *\nDisallow: /private/\n")
            else:
                self.reply(200, b"the page")

        def reply(self, code, body=b""):
            self.send_response(code)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            if body and self.command == "GET":
                self.wfile.write(body)

        def log_message(self, *_):
            pass

    class DropsTheHeadsAsk(Probe):
        """Serve robots.txt, but drop the connection on the page's HEAD."""

        def answer(self, method):
            if method == "HEAD":
                self.close_connection = True  # nothing is answered: a drop
                return
            super().answer(method)

    class AnswersOnlyOurName(Probe):
        """403 to every client that does not say our name."""

        def answer(self, method):
            if self.headers.get("User-Agent") != USER_AGENT:
                self.reply(403)
                return
            super().answer(method)

    class ServerInTrouble(Probe):
        """Answer 5xx to both asks of the page."""

        def answer(self, method):
            if self.path == "/robots.txt":
                super().answer(method)
            else:
                self.reply(500)

    parts = [
        ("the connection drops on the page's HEAD", DropsTheHeadsAsk, "ok"),
        ("the site answers 403 to every other name", AnswersOnlyOurName, "ok"),
        ("the server answers 5xx to both asks", ServerInTrouble, "unknown"),
    ]
    failed = 0
    for part, probe, verdict in parts:
        server = HTTPServer(("127.0.0.1", 0), probe)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        got, reason = ask(f"http://127.0.0.1:{server.server_address[1]}/page")
        server.shutdown()
        server.server_close()
        print(f"{part}: {got}, {reason}")
        failed += got != verdict
    print(f"{len(parts) - failed} of {len(parts)} checks passed")
    return 1 if failed else 0


def main(args: list[str]) -> int:
    if "--self-test" in args:
        return self_test()
    external = "--external" in args
    files = [Path(a) for a in args if not a.startswith("--")] or tracked_markdown()
    if external:
        gone, unknown, asked = check_external(files)
        for line in gone + unknown:
            print(line)
        print(f"{len(files)} files, {asked} addresses, {len(gone)} gone, {len(unknown)} unknown")
        return 1 if gone else 0
    problems = [p for f in files for p in check(f)]
    for p in problems:
        print(p)
    print(f"{len(files)} files, {len(problems)} broken links")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
