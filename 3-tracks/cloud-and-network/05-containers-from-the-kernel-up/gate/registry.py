"""Make up images, and serve them like a registry that has a few bad habits.

It shares no code with the runtime. Tar, gzip, digests and HTTP come from Python's
standard library here, so a mistake in ours can't be on both sides.
"""

import gzip
import hashlib
import io
import json
import tarfile
import threading
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LAYER = "application/vnd.oci.image.layer.v1.tar+gzip"
TOKEN = "made-up-token"


def digest(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def entry(name: str, data: bytes = b"", kind: bytes = tarfile.REGTYPE, link: str = "",
          mode: int = 0o644, claims: int | None = None) -> tuple[tarfile.TarInfo, bytes]:
    info = tarfile.TarInfo(name)
    info.type, info.linkname, info.mode = kind, link, mode
    info.size = len(data) if claims is None else claims
    return info, data


def directory(name: str) -> tuple[tarfile.TarInfo, bytes]:
    return entry(name, kind=tarfile.DIRTYPE, mode=0o755)


def layer(entries: list[tuple[tarfile.TarInfo, bytes]], root: Path | None = None) -> bytes:
    """A plain archive: everything in `root`, then these entries exactly as they are."""
    out = io.BytesIO()
    if root:
        whole = io.BytesIO()
        with tarfile.open(fileobj=whole, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for path in sorted(root.iterdir()):
                tar.add(path, path.name)
            end = tar.offset
        out.write(whole.getvalue()[:end])  # without the end mark: there's more to come
    for info, data in entries:
        out.write(info.tobuf(tarfile.PAX_FORMAT) + data)
        out.write(bytes(-len(data) % 512))
    out.write(bytes(1024))
    return out.getvalue()


class Registry:
    """Two servers. The first wants a token, and sends clients to the second for the blobs."""

    def __init__(self) -> None:
        self.manifests: dict[str, bytes] = {}
        self.blobs: dict[str, bytes] = {}
        self.cut: set[str] = set()  # blobs whose first download stops halfway
        self.log: list[tuple[str, str, Message]] = []  # who was asked, for what, and how
        self.door = self._serve(self._at_the_door)
        self.warehouse = self._serve(self._in_the_warehouse)
        self.host = f"127.0.0.1:{self.door.server_port}"

    def add(self, tag: str, layers: list[bytes], config: dict | None = None,
            lie: bytes | None = None, spoil: bool = False) -> str:
        """Returns the image's digest. `lie` replaces the last layer, but not in the config.
        `spoil` changes one byte of it, and nothing that describes it."""
        diff_ids = [digest(plain) for plain in layers]
        if lie:
            layers = [*layers[:-1], lie]
        zipped = [gzip.compress(plain, 1, mtime=0) for plain in layers]
        about = json.dumps({"config": config or {}, "rootfs": {"diff_ids": diff_ids}}).encode()
        manifest = json.dumps({
            "config": {"digest": digest(about), "size": len(about)},
            "layers": [{"mediaType": LAYER, "digest": digest(z), "size": len(z)} for z in zipped],
        }).encode()
        for blob in [about, *zipped]:
            self.blobs[digest(blob)] = blob
        if spoil:
            last = bytearray(zipped[-1])
            last[len(last) // 2] ^= 1
            self.blobs[digest(zipped[-1])] = bytes(last)
        index = json.dumps({"manifests": [
            {"digest": digest(b"another machine's"), "size": 1,
             "platform": {"os": "linux", "architecture": "s390x"}},
            *({"digest": digest(manifest), "size": len(manifest),
               "platform": {"os": "linux", "architecture": a}} for a in ("amd64", "arm64")),
        ]}).encode()
        self.manifests |= {tag: index, digest(index): index, digest(manifest): manifest}
        return digest(index)

    def close(self) -> None:
        for server in (self.door, self.warehouse):
            server.shutdown()
            server.server_close()

    def _serve(self, answer) -> ThreadingHTTPServer:
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                answer(self)

            def log_message(self, *_) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server

    def _at_the_door(self, client: BaseHTTPRequestHandler) -> None:
        self.log.append(("door", client.path, client.headers))
        what, which = client.path.split("/")[-2:]
        if client.path.startswith("/token"):
            return _send(client, 200, json.dumps({"token": TOKEN}).encode())
        if client.headers.get("Authorization") != f"Bearer {TOKEN}":
            realm = f'Bearer realm="http://{self.host}/token",service="gate"'
            return _send(client, 401, b"", {"WWW-Authenticate": realm})
        if what == "manifests" and which in self.manifests:
            return _send(client, 200, self.manifests[which])
        if what == "blobs" and which in self.blobs:
            # Another name for the same machine, so for a client it's another host.
            there = f"http://localhost:{self.warehouse.server_port}/{which}"
            return _send(client, 307, b"", {"Location": there})
        return _send(client, 404, b"")

    def _in_the_warehouse(self, client: BaseHTTPRequestHandler) -> None:
        self.log.append(("warehouse", client.path, client.headers))
        blob = self.blobs[client.path[1:]]
        if start := client.headers.get("Range"):
            rest = blob[int(start.removeprefix("bytes=").removesuffix("-")):]
            return _send(client, 206, rest)
        if client.path[1:] in self.cut:
            self.cut.remove(client.path[1:])
            return _send(client, 200, blob, stop=len(blob) // 2)
        return _send(client, 200, blob)


def _send(client: BaseHTTPRequestHandler, status: int, body: bytes,
          headers: dict[str, str] | None = None, stop: int | None = None) -> None:
    client.send_response(status)
    for name, value in (headers or {}).items():
        client.send_header(name, value)
    client.send_header("Content-Length", str(len(body)))
    client.end_headers()
    try:
        client.wfile.write(body[:stop])
    except ConnectionError:
        pass  # the client has heard enough
