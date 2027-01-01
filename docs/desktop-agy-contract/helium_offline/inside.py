"""Initialize only after the launcher has removed the host network and home."""

import hashlib
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

from launcher import CLI, PIN, namespaces, pinned


def main(mode, parent_net):
    before = json.loads(parent_net)
    assert all(before[k] != v for k, v in namespaces().items())
    status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines())
    assert int(status["NoNewPrivs"]) == 1 and all(
        int(v, 16) == 0 for k, v in status.items() if k.startswith("Cap")
    )
    assert (
        socket.if_nameindex() == [(1, "lo")] and len(Path("/proc/net/route").read_text().splitlines()) == 1
    )
    assert (
        not Path("/home").exists()
        and not Path("/run/user").exists()
        and not Path("/tmp/.X11-unix").exists()
    )
    assert not any(k in os.environ for k in ("DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"))
    assert not any(
        os.readlink(q).startswith("socket:") for q in Path("/proc/self/fd").iterdir() if q.exists()
    )
    assert Path.home() == Path("/isolated") and Path(__file__) == Path("/lab/inside.py")
    assert not Path("/old").exists() and os.statvfs("/proc/sys").f_flag & os.ST_RDONLY
    print(
        json.dumps(
            dict(
                isolated=True,
                interfaces=["lo"],
                routes=0,
                mode=mode,
                distinctNamespaces=list(before),
                caps=0,
                noNewPrivs=True,
                inheritedSockets=0,
            )
        ),
        flush=True,
    )
    Path("/run/offline").mkdir(mode=0o700)
    Path("/tmp").chmod(0o1777)
    Path("/tmp/.X11-unix").mkdir()
    os.environ["__EGL_VENDOR_LIBRARY_FILENAMES"] = "/usr/share/glvnd/egl_vendor.d/50_mesa.json"
    for file in ("seatd-pipe", "libseatd_screen.so"):
        pinned(Path("/release") / file)
    subprocess.run(["/usr/bin/unshare", "-Urn", "/usr/bin/true"], check=True)
    profile = Path("/isolated/.gemini/antigravity-cli")
    for name in ("brain", "conversations", "mcp"):
        (profile / name).mkdir(parents=True)
    (profile / "settings.json").write_text(
        json.dumps({"model": "Gemini Helium (Low)", "trustedWorkspaces": ["/work"]})
    )
    print(json.dumps({"verified": {k: PIN[k] for k in ("seatd-pipe", "libseatd_screen.so")}}), flush=True)
    if mode == "checks":
        from checks import run

        run()
        return
    if mode.startswith("native"):
        from launcher import verified_marker

        pinned(Path("/release/agy"))
        marker = profile / "cache/onboarding.json"
        if mode in ("native", "native-egress"):
            before = verified_marker(marker)
            assert os.statvfs(marker).f_flag & os.ST_RDONLY
        else:
            assert not marker.exists()
        print(
            json.dumps(dict(agy=PIN["agy"], readOnlyCompletedMarker=mode in ("native", "native-egress"))),
            flush=True,
        )
    pinned(Path("/isolated/.config/Claude-3p/claude-code") / CLI)
    app = Path("/usr/lib/claude-desktop")
    pinned(app / "claude-desktop")
    for archive in ("app.asar", "ion-dist.asar"):
        with (app / "resources" / archive).open("rb") as f:
            assert hashlib.file_digest(f, "sha256").hexdigest() == PIN[archive]
    print(
        json.dumps(
            {"verified": {k: PIN[k] for k in ("claude", "claude-desktop", "app.asar", "ion-dist.asar")}}
        ),
        flush=True,
    )
    base = Path("/isolated/.config/Claude-3p")
    lib = base / "configLibrary"
    lib.mkdir(parents=True)
    key = "bbbbbbbb-1111-4444-9999-ffffffffffff"
    (lib / "_meta.json").write_text(
        json.dumps(dict(appliedId=key, entries=[dict(name="Offline only", id=key)]))
    )
    (lib / (key + ".json")).write_text(
        json.dumps(
            dict(
                inferenceProvider="gateway",
                inferenceGatewayBaseUrl="http://127.0.0.1:19184",
                inferenceCredentialKind="helper-script",
                inferenceCredentialHelper="/lab/dummy.py",
                modelDiscoveryEnabled=False,
                defaultModelEffort="low",
                inferenceModels=[
                    {
                        "name": "claude-antigravity--gem-helium",
                        "labelOverride": "Gemini Helium",
                        "maxEffort": "high",
                        "anthropicFamilyTier": "opus",
                        "behavesAs": "claude-opus-5-6",
                        "isFamilyDefault": True,
                    }
                ],
                deploymentMode="3p",
                deploymentDisplayName="Offline only",
                isClaudeCodeForDesktopEnabled=True,
                claudeCodeProcessWrapperEnabled=True,
            )
        )
    )
    (base / "claude_desktop_config.json").write_text('{"deploymentMode":"3p"}')
    for tool, data in (("code", {"processWrapper": "/lab/wrapper.py"}),):
        path = Path("/etc/claude-" + tool)
        path.mkdir()
        (path / "managed-settings.json").write_text(json.dumps(data))
    subprocess.run(
        [
            "/usr/bin/xvfb-run",
            "-n",
            "537",
            "-s",
            "-screen 0 1500x1000x24 -nolisten tcp -extension GLX",
            "python3",
            "-B",
            "/lab/ui.py",
            mode,
        ],
        check=True,
    )

    if mode in ("native", "native-egress"):
        assert before == verified_marker(marker)
        print(json.dumps(dict(snapshotUnchanged=True)))


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit(1)
    main(*sys.argv[1:])
