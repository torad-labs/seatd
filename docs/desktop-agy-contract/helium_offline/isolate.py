"""Build the private root, then permanently drop namespace capabilities."""

import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))


def run(*args):
    subprocess.run(args, check=True, stdin=subprocess.DEVNULL)


def mount(*args):
    run("/usr/bin/mount", "-n", *args)


def readonly(source, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    if source.is_dir():
        dest.mkdir()
    else:
        dest.touch()
    mount("--bind", source, dest)
    mount("-o", "remount,bind,ro,nosuid,nodev", dest)


def bootstrap(mode, scratch, parent_ns, pipe, library, agy, marker, cli):
    from launcher import CLI, PIN, namespaces

    os.umask(0o022)
    before = json.loads(parent_ns)
    assert os.getpid() == 1 and os.getuid() > 0
    assert all(before[k] != v for k, v in namespaces().items())
    assert not any("shared:" in line for line in Path("/proc/self/mountinfo").read_text().splitlines())
    run("/usr/bin/ip", "link", "set", "lo", "up")
    root = Path(scratch)
    assert root.resolve() == root and not list(root.iterdir())
    mount("-t", "tmpfs", "-o", "nosuid,nodev,mode=755", "tmpfs", root)
    os.chdir(root)
    for folder in ("isolated", "work", "run", "tmp", "var", "dev", "dev/shm", "dev/pts", "proc", "etc"):
        Path(folder).mkdir()
    for name in ("null", "zero", "random", "urandom", "tty", "full"):
        Path("dev", name).touch()
        mount("--bind", "/dev/" + name, "dev/" + name)
    mount("-t", "devpts", "-o", "newinstance,ptmxmode=0666,mode=620", "devpts", "dev/pts")
    Path("dev/ptmx").symlink_to("pts/ptmx")
    Path("dev/fd").symlink_to("/proc/self/fd")
    for fd, name in enumerate(("stdin", "stdout", "stderr")):
        Path("dev", name).symlink_to("fd/" + str(fd))
    mount("-t", "proc", "-o", "nosuid,nodev,noexec", "proc", "proc")
    mount("--bind", "proc/sys", "proc/sys")
    mount("-o", "remount,bind,ro,nosuid,nodev,noexec", "proc/sys")
    for name in ("bin", "lib", "lib64", "sbin"):
        Path(name).symlink_to("usr/" + name)
    for name in (
        "usr/bin",
        "usr/lib",
        "usr/lib64",
        "usr/share",
        "usr/sbin",
        "etc/fonts",
        "etc/alternatives",
        "etc/ld.so.cache",
    ):
        readonly(Path("/" + name), Path(name))
    if Path("usr/share/ollama").is_dir():
        mount("-t", "tmpfs", "-o", "ro,nosuid,nodev,noexec", "tmpfs", "usr/share/ollama")
    for file in sorted(HERE.glob("*.py")):
        readonly(file, Path("lab", file.name))
    Path("isolated/native-store").mkdir(mode=0o700)
    Path("isolated/.gemini/antigravity-cli").mkdir(parents=True)
    mount("--bind", "isolated/native-store", "isolated/.gemini/antigravity-cli")
    if agy != "-":
        readonly(Path(agy), Path("release/agy"))
    if marker != "-":
        from launcher import verified_marker

        source = Path(marker)
        target = Path("isolated/.gemini/antigravity-cli/cache/onboarding.json")
        verified_marker(source)
        private = Path("isolated/.onboarding")
        private.write_bytes(source.read_bytes())
        verified_marker(private.absolute())
        readonly(private, target)
        private.unlink()
        verified_marker(target.absolute())
    readonly(Path(pipe), Path("release/seatd-pipe"))
    readonly(Path(library), Path("release/libseatd_screen.so"))
    if cli != "-":
        binary = Path(cli)
        marker = binary.with_name(".verified")
        payload = binary.with_name(".payload")
        assert all(m.is_file() and not m.is_symlink() for m in (marker, payload, binary))
        assert marker.read_text() == "b6c7bb2d1f4e027908d26d995486368c4e28b394a9f2534d3dadfbc1660b3612"
        assert json.loads(payload.read_bytes()) == {"sha256": PIN["claude"], "size": binary.stat().st_size}
        for metadata in (marker, payload):
            assert metadata.is_file() and not metadata.is_symlink()
            readonly(metadata, Path("isolated/.config/Claude-3p/claude-code", CLI).with_name(metadata.name))
        readonly(Path(cli), Path("isolated/.config/Claude-3p/claude-code", CLI))
    Path("etc/passwd").write_text(
        f"root:x:0:0:root:/root:/bin/sh\ndemo:x:{os.getuid()}:{os.getgid()}:Offline:/isolated:/bin/sh\n"
    )
    Path("etc/group").write_text(f"root:x:0:\ndemo:x:{os.getgid()}:\n")
    Path("etc/hosts").write_text("127.0.0.1 localhost\n")
    Path("etc/machine-id").write_text("1" * 32 + "\n")
    Path("etc/nsswitch.conf").write_text("hosts: files\npasswd: files\ngroup: files\n")
    Path("old").mkdir()
    run("/usr/bin/pivot_root", ".", "old")
    os.chdir("/")
    run("/usr/bin/umount", "-nl", "/old")
    Path("/old").rmdir()
    os.chdir("/work")
    os.closerange(3, os.sysconf("SC_OPEN_MAX"))
    env = dict(
        HOME="/isolated",
        USER="demo",
        LANG="C.UTF-8",
        PATH="/lab:/usr/bin",
        XDG_RUNTIME_DIR="/run/offline",
        XDG_CONFIG_HOME="/isolated/.config",
        XDG_DATA_HOME="/isolated/.local/share",
        XDG_CACHE_HOME="/isolated/.cache",
        XDG_SESSION_TYPE="x11",
        OMP_THREAD_LIMIT="1",
        PYTHONDONTWRITEBYTECODE="1",
    )
    os.execve(
        "/usr/bin/setpriv",
        [
            "setpriv",
            "--no-new-privs",
            "--bounding-set=-all",
            "--inh-caps=-all",
            "--ambient-caps=-all",
            "--",
            "/usr/bin/python3",
            "-B",
            "/lab/inside.py",
            mode,
            parent_ns,
        ],
        env,
    )


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit(1)
    bootstrap(*sys.argv[1:])
