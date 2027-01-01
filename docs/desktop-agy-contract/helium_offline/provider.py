"""Loopback request boundary. Only a successful admission calls the synthetic provider."""

import http.server
import json
import secrets
import threading
from pathlib import Path

from admission import PATH, examine
from attribution import identify
from policy import ANSWER, decode
from provider_checks import controls, socket_control

PORT = 19185
HOST = f"127.0.0.1:{PORT}"
PLACEHOLDER = Path("/run/offline/gateway-placeholder")


def environment():
    return dict(
        AGY_LLM_GATEWAY_URL="http://" + HOST,
        AGY_LLM_GATEWAY_API_KEY=PLACEHOLDER.read_text(),
        AGY_LLM_GATEWAY_MODELS="gemini-helium-low,gemini-helium-high",
    )


class Provider:
    def __init__(self):
        self.receipts = []

    def generate(self, identity):
        assert not self.receipts
        self.receipts.append(
            dict(**identity, model="gemini-helium", thinkingLevel="LOW", task="foreground")
        )
        part = {
            "content": {"role": "model", "parts": [{"text": ANSWER}]},
            "finishReason": "STOP",
            "index": 0,
        }
        return (
            b"data: " + json.dumps(dict(candidates=[part], modelVersion="gemini-helium")).encode() + b"\n\n"
        )


def start():
    with PLACEHOLDER.open("x") as file:
        file.write(secrets.token_hex(16))
    listener = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Gate)
    listener.provider = Provider()
    listener.events = []
    listener.lock = threading.Lock()
    threading.Thread(target=listener.serve_forever, daemon=True).start()
    return listener


class Gate(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.close_connection = True
        try:
            response = self.decide()
        except (OSError, ValueError, TypeError, KeyError, RecursionError) as error:
            self.server.events.append(dict(deny=type(error).__name__))
            response = None
        if response is None:
            body = b'{"error":{"code":403,"message":"offline denial","status":"PERMISSION_DENIED"}}'
            self.send_response(403)
            self.send_header("Content-Type", "application/json")
        else:
            body = response
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def decide(self):
        fields = [k.lower() for k in self.headers]
        required = {
            "host",
            "user-agent",
            "content-length",
            "authorization",
            "content-type",
            "x-goog-ext-525006001-bin",
            "accept-encoding",
        }
        size = self.headers.get("Content-Length", "")
        if (
            self.requestline != f"POST {PATH} HTTP/1.1"
            or self.headers.get("Host") != HOST
            or self.headers.get("Content-Type") != "application/json"
            or self.headers.get("Authorization") != "Bearer " + environment()["AGY_LLM_GATEWAY_API_KEY"]
            or len(fields) != len(required)
            or set(fields) != required
            or not size.isascii()
            or not size.isdigit()
            or len(size) > 6
            or not 1 <= int(size) <= 131072
        ):
            self.server.events.append(dict(deny="transport"))
            return None
        raw = self.rfile.read(int(size))
        if len(raw) != int(size):
            raise ValueError("truncated")
        identity = identify(self.connection)
        if identity["origin"] != "native":
            self.server.events.append(dict(deny="origin", **identity))
            return None
        expected = Path("/tmp/expected").read_text()
        result = examine(self.path, raw, expected)
        if result != "allow":
            event = dict(deny=result, **identity)
            if result == "purpose":
                data = decode(raw)
                event.update(
                    low=True,
                    messageEnvelope=data["contents"][0]["parts"][0]["text"]
                    == "<message>\n" + expected + "\n</message>",
                )
            self.server.events.append(event)
            return None
        mutations = controls(self.path, decode(raw), expected, examine)
        socket_control(PORT, self.path, raw, self.headers)
        if identify(self.connection) != identity:
            raise ValueError("connection changed")
        with self.server.lock:
            self.server.events.append(dict(negativeCases=mutations))
            response = self.admit(identity)
            if response is not None:
                assert self.admit(identity) is None
            return response

    def admit(self, identity):
        if self.server.provider.receipts:
            self.server.events.append(dict(deny="replay", synthetic=True))
            return None
        return self.server.provider.generate(identity)


def stopped(listener):
    import socket

    listener.shutdown()
    listener.server_close()
    try:
        with socket.create_connection(("127.0.0.1", PORT)):
            raise AssertionError("unexpected service after gate shutdown")
    except ConnectionRefusedError:
        return True
