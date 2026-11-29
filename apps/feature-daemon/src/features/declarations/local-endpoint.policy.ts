/**
 * The model endpoint a seat's harness calls, for a provider that takes one. It must stay on this
 * machine so an episode's prompts and trajectories never leave it (Fleet `SeatTable.kt`
 * `LocalEndpoint`, rule C9). There is no override: a remote endpoint is a schema change, never a
 * declaration value.
 */

const LOOPBACK_HTTP_SCHEMES: readonly string[] = ["http://", "https://"];
const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "localhost"];
const IPV6_LOOPBACK_AUTHORITY_PREFIX = "[::1]:";
const UNIX_ENDPOINT_PREFIX = "unix:";
const PORT_DIGITS = /^\d+$/u;
const AUTHORITY_END = /[/?#]/u;
/** The last C0 control character, and DEL: the codes an environment value must not carry. */
const LAST_C0_CONTROL_CODE = 0x1f;
const DEL_CODE = 0x7f;

function isPort(text: string): boolean {
  return PORT_DIGITS.test(text);
}

/** `host:port` with the host an exact loopback literal and the port a run of digits. */
function isLoopbackAuthority(authority: string): boolean {
  if (authority.startsWith(IPV6_LOOPBACK_AUTHORITY_PREFIX)) {
    return isPort(authority.slice(IPV6_LOOPBACK_AUTHORITY_PREFIX.length));
  }
  const colon = authority.indexOf(":");
  if (colon <= 0) {
    return false;
  }
  return LOOPBACK_HOSTS.includes(authority.slice(0, colon)) && isPort(authority.slice(colon + 1));
}

/** A C0 control character or DEL, which an environment value must not carry. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= LAST_C0_CONTROL_CODE || code === DEL_CODE) {
      return true;
    }
  }
  return false;
}

/** What a refused endpoint is told, the shape Fleet names. */
export const LOCAL_ENDPOINT_RULE =
  "endpoint must be loopback http(s)://<host>:<port> or unix:<absolute path>";

/**
 * True for `unix:` followed by an absolute path, or a loopback `http://` or `https://` URL whose
 * authority is exactly `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`. The authority is
 * parsed up to the first `/`, `?` or `#` and never prefix-matched, and any `@` in it is refused, so
 * `http://127.0.0.1:8080@evil.example` is not loopback. A control character anywhere is refused too,
 * because the endpoint reaches the harness as an environment value.
 */
export function isLocalEndpoint(endpoint: string): boolean {
  if (hasControlCharacter(endpoint)) {
    return false;
  }
  if (endpoint.startsWith(UNIX_ENDPOINT_PREFIX)) {
    return endpoint.slice(UNIX_ENDPOINT_PREFIX.length).startsWith("/");
  }
  const scheme = LOOPBACK_HTTP_SCHEMES.find((prefix) => endpoint.startsWith(prefix));
  if (scheme === undefined) {
    return false;
  }
  const rest = endpoint.slice(scheme.length);
  const end = rest.search(AUTHORITY_END);
  let authority = rest;
  if (end !== -1) {
    authority = rest.slice(0, end);
  }
  return !authority.includes("@") && isLoopbackAuthority(authority);
}
