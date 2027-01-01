"""Mutate a real in-memory generation request. Never save the body or its headers."""

import json
from copy import deepcopy


def controls(path, body, expected, judge):
    cases = []

    def reject(name, change):
        specimen = deepcopy(body)
        change(specimen)
        assert judge(path, json.dumps(specimen).encode(), expected) != "allow", name
        cases.append(name)

    def effort(level):
        reject(
            "effort " + str(level),
            lambda d: d["generationConfig"]["thinkingConfig"].update(thinkingLevel=level),
        )

    for level in ["HIGH", "MEDIUM", "low", "", None, False]:
        effort(level)
    reject("missing effort", lambda d: d["generationConfig"].pop("thinkingConfig"))
    reject("second effort", lambda d: d["generationConfig"].update(effort="high"))
    reject(
        "budget conflict", lambda d: d["generationConfig"]["thinkingConfig"].update(thinkingBudget=10000)
    )
    for key in ["fallbackModel", "model", "contents2", "agent", "effort"]:
        reject(key, lambda d: d.update({key: "other"}))
    for value in ["title", "background summary", "/setup-claude"]:
        reject(value, lambda d: d["contents"][0]["parts"][0].update(text=value + " " + expected))
    reject("second turn", lambda d: d["contents"].append(d["contents"][0]))
    reject("extra part", lambda d: d["contents"][0]["parts"].append(dict(text="/setup-claude")))
    reject("wrong role", lambda d: d["contents"][0].update(role="model"))
    reject("tools", lambda d: d.update(tools=[]))
    reject("system", lambda d: d.update(systemInstruction={}))
    reject("extra label", lambda d: d["labels"].update(background="true"))
    reject("title source", lambda d: d["labels"].update(trajectory_source="title"))
    reject(
        "metadata",
        lambda d: d["contents"][0]["parts"][0].update(text=d["contents"][0]["parts"][0]["text"] + " title"),
    )
    raw = json.dumps(body).encode()
    assert (
        judge(path, raw.replace(b'"thinkingLevel"', b'"thinkingLevel":"HIGH","thinkingLevel"'), expected)
        != "allow"
    )
    cases.append("duplicate effort")
    for other in [
        path.replace("helium", "neon"),
        path.replace("helium", "helium-high"),
        path + "?model=other",
        "/v1/messages",
    ]:
        assert judge(other, raw, expected) != "allow"
        cases.append(other)
    return cases


def socket_control(port, path, body, headers):
    import http.client

    client = http.client.HTTPConnection("127.0.0.1", port)
    try:
        client.putrequest("POST", path, skip_host=True, skip_accept_encoding=True)
        for key, value in headers.items():
            client.putheader(key, value)
        client.endheaders(body)
        assert client.getresponse().status == 403
    finally:
        client.close()
