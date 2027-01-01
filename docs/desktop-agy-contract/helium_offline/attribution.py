"""Attribute a Linux loopback request to a unique, still-open client socket."""

import json
import os
from pathlib import Path

from policy import native


def inode(client, listener):
    def address(endpoint):
        ip, port = endpoint
        if ip != "127.0.0.1":
            raise ValueError("not loopback")
        return f"0100007F:{port:04X}"

    pair = [address(client), address(listener)]
    rows = [row.split() for row in Path("/proc/net/tcp").read_text().splitlines()[1:]]
    (number,) = [r[9] for r in rows if r[1:3] == pair and r[3] == "01" and int(r[9]) > 0]
    return number


def owner(number):
    found = set()
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            for fd in (proc / "fd").iterdir():
                try:
                    if os.readlink(fd) == "socket:[" + number + "]":
                        found.add(proc)
                except FileNotFoundError:
                    continue
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    (peer,) = found
    return peer


def parent(proc):
    (pid,) = [
        int(line.split()[1])
        for line in (proc / "status").read_text().splitlines()
        if line.startswith("PPid:")
    ]
    return Path("/proc") / str(pid)


def cmd(proc):
    return (proc / "cmdline").read_bytes().decode().rstrip("\0").split("\0")


def identify(sock):
    client, listener = sock.getpeername(), sock.getsockname()
    number = inode(client, listener)
    peer = owner(number)
    agy = "/release/agy"
    if not os.path.samefile(peer / "exe", agy):
        return {"origin": "other"}
    args = cmd(peer)
    if args[0] != agy or not native(args[1:]):
        return {"origin": "other-agy"}
    if unique() != peer:
        return {"origin": "ambiguous"}
    ancestor = parent(peer)
    for _ in range(2):
        if not os.path.samefile(ancestor / "exe", "/usr/bin/bwrap"):
            break
        ancestor = parent(ancestor)
    if not os.path.samefile(ancestor / "exe", "/release/seatd-pipe"):
        return {"origin": "other-parent"}
    witness = json.loads(Path("/tmp/pipe-owner").read_text())
    if record(ancestor) != witness or not os.readlink(peer / "fd/0").startswith("/dev/pts/"):
        return {"origin": "unbound"}
    if inode(client, listener) != number or owner(number) != peer:
        raise ValueError("socket changed")
    return dict(
        origin="native", socket=number, agyPid=int(peer.name), pipePid=int(ancestor.name), argv=args[1:6]
    )


def record(proc):
    return dict(
        pid=int(proc.name), start=(proc / "stat").read_text().rsplit(")", 1)[1].split()[19], argv=cmd(proc)
    )


def unique():
    verified = []
    for candidate in Path("/proc").glob("[0-9]*"):
        try:
            if os.path.samefile(candidate / "exe", "/release/agy") and native(cmd(candidate)[1:]):
                verified.append(candidate)
        except (PermissionError, FileNotFoundError):
            continue
    (agy,) = verified
    return agy


def fresh():
    agy = unique()
    assert "owner ready" not in Path("/tmp/transport").read_text()
    return dict(nativePid=int(agy.name), ready=False, forwarded=False)
