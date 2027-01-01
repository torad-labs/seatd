"""Adversarial offline probes through actual loopback transport."""

import http.client
import json
import threading

from gateway import HOST, PATH, PORT, server
from policy import BODY, LAUNCH, MODEL, control, launch, native


def request(raw, path=PATH, extra=()):
    client = http.client.HTTPConnection("127.0.0.1", PORT)
    try:
        client.putrequest("POST", path)
        for k, v in [("Content-Type", "application/json"), ("Content-Length", str(len(raw))), *extra]:
            client.putheader(k, v)
        client.endheaders(raw)
        return client.getresponse().status
    finally:
        client.close()


def wire():
    base = json.dumps(BODY).encode()
    messages = {
        "onboarding": dict(
            BODY,
            model="claude-opus-5-6",
            output_config={"effort": "high"},
            messages=[dict(role="user", content="/setup-claude")],
        ),
        "setupOnLow": dict(BODY, messages=[dict(role="user", content="/setup-claude")]),
        "title": dict(BODY, model="claude-haiku", purpose="title"),
        "metadata": dict(BODY, purpose="background"),
        "effortConflict": dict(BODY, effort="high"),
        "fallback": dict(BODY, fallback_model="claude-opus-5-6"),
        "extraTools": dict(BODY, tools=[]),
        "uppercase": dict(BODY, model=MODEL.upper()),
        "suffix": dict(BODY, model=MODEL + "[1m]"),
        "alias": dict(BODY, model="gemini-helium-low"),
        "other": dict(BODY, model="claude-antigravity--gem-4-neon"),
        "blank": {},
        "array": [BODY],
        "missingModel": {"output_config": {"effort": "low"}},
        "missingEffort": {"model": MODEL},
        "wrongType": dict(BODY, model=[MODEL]),
        "float": dict(BODY, max_tokens=8.0),
    }
    for effort in ["high", "medium", "xhigh", "", "Low", None, False, {}]:
        messages["effort=" + str(effort)] = dict(BODY, output_config={"effort": effort})
    raw = {name: json.dumps(message).encode() for name, message in messages.items()}
    raw.update(
        duplicateModel=b'{"model":"other",' + base[1:],
        duplicateEffort=base.replace(b'"effort"', b'"effort":"high","effort"'),
        syntax=b"{",
        nonfinite=b"NaN",
        invalidUtf8=b"\xff",
    )
    sink = server()
    worker = threading.Thread(target=sink.serve_forever)
    worker.start()
    report = {}
    try:
        assert request(base) == 200
        for name, body in raw.items():
            assert request(body) == 403, name
            report[name] = sink.events[-1]
        for path in ("/v1/messages?beta=true", "/v1/responses", "/v1/messages/batches", "/v1/models"):
            assert request(base, path) == 403
            report[path] = sink.events[-1]
        for header in [
            ("Host", HOST),
            ("Transfer-Encoding", "chunked"),
            ("Content-Encoding", "gzip"),
            ("X-Model", "other"),
            ("Content-Length", "0"),
        ]:
            assert request(base, extra=[header]) == 403
            report[header[0]] = sink.events[-1]
        assert sink.events.count("accept") == 1
    finally:
        sink.shutdown()
        worker.join()
        sink.server_close()
    try:
        request(base)
    except ConnectionRefusedError:
        return {"syntheticAllowed": 1, "blocked": report, "gateDown": "refused"}
    raise AssertionError("unexpected listener after shutdown")


def commands():
    native_args = [
        "--no-server",
        "--model",
        "gemini-helium",
        "--effort",
        "low",
        "--add-dir",
        "/tmp",
        "--add-dir",
        "/tmp",
    ]
    from pathlib import Path

    for i, name in [(6, "launches"), (8, "mcp")]:
        native_args[i] = "/run/offline/seatd-pipe-" + name + "-" + "1" * 36
        Path(native_args[i]).mkdir()
    assert native(native_args) and launch(LAUNCH)
    extra = [
        ["--permission-mode", "bypassPermissions"],
        ["--fallback-model", "other"],
        ["--model", MODEL],
        ["--model", "other"],
        ["--effort", "high"],
        ["--effort", "low"],
        ["--model=" + MODEL],
        ["--resume", "previous"],
        ["--agy-wire=direct"],
        ["--print"],
        ["--"],
    ]
    for conflict in extra:
        for predicate, args in [(native, native_args), (launch, LAUNCH)]:
            assert not predicate(args + conflict) and not predicate(conflict + args)
    for predicate, args in [(native, native_args), (launch, LAUNCH)]:
        for n in range(len(args)):
            assert not predicate(args[:n] + args[n + 1 :])
    for value in ("high", "LOW", "", "low ", "xhigh"):
        assert not launch([*LAUNCH[:-1], value])
        assert not native([*native_args[:4], value, *native_args[5:]])
    for value in ("other", "gemini-helium-low", MODEL + "[1m]", MODEL.upper()):
        assert not launch(["--model", value, "--effort", "low"])
        assert not native([*native_args[:2], value, *native_args[3:]])
    frame = {"type": "control_request", "request_id": "test"}
    for bad in [
        {"subtype": "initialize", "model": "other"},
        {"subtype": "initialize", "effort": "high"},
        {"subtype": "set_model", "model": "other"},
        {"subtype": "set_model", "model": MODEL, "effort": "high"},
        {"subtype": "set_effort", "effort": "high"},
        {"subtype": "set_settings", "settings": {}},
    ]:
        assert not control(dict(frame, request=bad))
    return {"launch": "fixed argv only", "control": "initialize or canonical set_model only"}


def run():
    from native import inner

    print(json.dumps({"wire": wire(), "commands": commands()}), flush=True)
    inner("/release/seatd-pipe", "/release/seatd-pipe", "/release/libseatd_screen.so")


def adversarial_launch(args, cwd):
    from wrapper import allowed

    assert not allowed(args, "/work")
    for flag in [
        "--model=other",
        "--effort=high",
        "--fallback-model=other",
        "--permission-mode=bypassPermissions",
    ]:
        assert not allowed(args + [flag], cwd)
    for i in range(len(args)):
        assert not allowed(args[:i] + args[i + 1 :], cwd)
        assert not allowed(args[:i] + [args[i] + "!"] + args[i + 1 :], cwd)
    for i in (16, 21):
        for field in ("model", "effort", "fallback", "env"):
            altered = args.copy()
            altered[i] = json.dumps(
                {**json.loads(args[i].removeprefix("--managed-settings=")), field: "other"}
            )
            assert not allowed(altered, cwd)


def adversarial_initialize(frame, cwd):
    from wrapper import permitted

    for name in ("model", "effort", "settings", "fallbackModel", "output_config"):
        assert not permitted({**frame, name: "other"}, cwd)
        assert not permitted({**frame, "request": {**frame["request"], name: "other"}}, cwd)
    for name in ("set_model", "set_effort", "apply_flag_settings"):
        assert not permitted({**frame, "request": {"subtype": name, "model": MODEL, "effort": "low"}}, cwd)


def adversarial_user(frame, cwd, session):
    from copy import deepcopy

    from policy import user

    for key, value in dict(
        parent_tool_use_id="other",
        type="background",
        session_id="elsewhere",
        client_platform="other",
        uuid="invalid",
        timestamp="bad",
        model="neon",
    ).items():
        assert not user({**frame, key: value}, cwd, session)
    for i in range(2):
        altered = deepcopy(frame)
        altered["message"]["content"][i]["text"] += " /setup-claude"
        assert not user(altered, cwd, session)
