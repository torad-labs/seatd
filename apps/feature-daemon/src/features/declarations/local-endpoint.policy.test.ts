import { describe, expect, test } from "bun:test";
import { isLocalEndpoint } from "./local-endpoint.policy.ts";

const LOOPBACK_ORIGIN = "http://127.0.0.1:8080";

/** Fleet `SeatTable.kt` `LocalEndpoint.isLocal`, row by row: what stays on this machine and what does not. */
interface EndpointRow {
  readonly endpoint: string;
  readonly isLocal: boolean;
  readonly why: string;
}

const ROWS: readonly EndpointRow[] = [
  { endpoint: "http://127.0.0.1:8080", isLocal: true, why: "IPv4 loopback with a port" },
  { endpoint: "http://127.0.0.1:8080/v1", isLocal: true, why: "a path after the authority" },
  {
    endpoint: "https://localhost:443/v1?x=1#y",
    isLocal: true,
    why: "https, localhost, a query and a fragment",
  },
  { endpoint: "http://[::1]:11434/v1", isLocal: true, why: "IPv6 loopback with a port" },
  { endpoint: "unix:/run/model.sock", isLocal: true, why: "a unix socket at an absolute path" },
  { endpoint: "unix:run/model.sock", isLocal: false, why: "a unix socket at a relative path" },
  { endpoint: "http://127.0.0.1", isLocal: false, why: "no port" },
  { endpoint: "http://127.0.0.1:", isLocal: false, why: "an empty port" },
  { endpoint: "http://127.0.0.1:80a", isLocal: false, why: "a port that is not digits" },
  { endpoint: "http://[::1]:", isLocal: false, why: "IPv6 loopback with an empty port" },
  { endpoint: "http://10.0.0.5:8080", isLocal: false, why: "a host that is not loopback" },
  {
    endpoint: "http://127.0.0.2:8080",
    isLocal: false,
    why: "another 127/8 address is not the exact literal",
  },
  {
    endpoint: "http://localhost.evil.example:8080",
    isLocal: false,
    why: "a host that only starts with localhost",
  },
  {
    endpoint: `${LOOPBACK_ORIGIN}@evil.example`,
    isLocal: false,
    why: "userinfo that hides the real host",
  },
  { endpoint: "http://user@127.0.0.1:8080", isLocal: false, why: "any @ in the authority" },
  { endpoint: "ftp://127.0.0.1:21", isLocal: false, why: "a scheme that is not http or https" },
  { endpoint: "HTTP://127.0.0.1:8080", isLocal: false, why: "the scheme is matched exactly, as Fleet does" },
  { endpoint: "127.0.0.1:8080", isLocal: false, why: "no scheme at all" },
  { endpoint: "", isLocal: false, why: "nothing" },
  {
    endpoint: "http://127.0.0.1:8080/v1\n",
    isLocal: false,
    why: "a control character, which an env value must not carry",
  },
];

function verdictOf(row: EndpointRow): "local" | "refused" {
  if (row.isLocal) {
    return "local";
  }
  return "refused";
}

describe("a local seat's endpoint stays on this machine", () => {
  for (const row of ROWS) {
    test(`${JSON.stringify(row.endpoint)} is ${verdictOf(row)}: ${row.why}`, () => {
      expect(isLocalEndpoint(row.endpoint)).toBe(row.isLocal);
    });
  }
});
