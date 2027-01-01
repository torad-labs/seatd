"""Private recording sink. It never opens an upstream socket."""

import http.server

from policy import MODEL, decision, decode

PORT = 19184
HOST = f"127.0.0.1:{PORT}"
PATH = "/v1/messages"


class Recorder(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def classify(self):
        headers = self.headers
        sizes = headers.get_all("Content-Length", [])
        if (
            self.requestline != f"POST {PATH} HTTP/1.1"
            or headers.get_all("Host") != [HOST]
            or headers.get_all("Content-Type") != ["application/json"]
            or len(sizes) != 1
            or "Transfer-Encoding" in headers
            or "Content-Encoding" in headers
        ):
            return "transport"
        size = sizes[0]
        if not size.isascii() or not size.isdigit() or len(size) > 5 or not 0 < int(size) <= 16384:
            return "size"
        raw = self.rfile.read(int(size))
        if len(raw) != int(size):
            return "truncated"
        if not all(
            key.lower() in ("host", "content-type", "content-length", "connection", "accept-encoding")
            for key in headers.keys()
        ):
            try:
                data = decode(raw)
                if isinstance(data, dict):
                    self.server.background.append(
                        {
                            "helium": data.get("model") == MODEL,
                            "noOutputConfig": "output_config" not in data,
                            "titleMentioned": b"title" in raw,
                            "setupMentioned": b"/setup-claude" in raw,
                        }
                    )
            except (ValueError, RecursionError):
                pass
            return "transport"
        return decision(raw)

    def do_GET(self):
        self.send_response(204 if self.path == "/offline-health" else 403)
        self.end_headers()

    def do_POST(self):
        self.close_connection = True
        verdict = self.classify()
        self.server.events.append(verdict)
        self.send_response(200 if verdict == "accept" else 403)
        self.send_header("Content-Length", "0")
        self.end_headers()


def server():
    instance = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Recorder)
    instance.events = []
    instance.background = []
    return instance


def available():
    import http.client

    client = http.client.HTTPConnection("127.0.0.1", PORT, timeout=2)
    try:
        client.request("GET", "/offline-health")
        return client.getresponse().status == 204
    except (OSError, http.client.HTTPException):
        return False
    finally:
        client.close()
