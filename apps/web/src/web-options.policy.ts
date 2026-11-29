interface WebOptions {
  readonly action: "serve" | "link" | "revoke" | "help";
  readonly root: string | undefined;
  readonly hostname: string;
  readonly port: number;
  readonly publicOrigin: string;
  readonly role: string;
  readonly isControl: boolean;
}

const WEB_USAGE = `usage: seatd-web serve [--root <path>] [--hostname <address>] [--port <port>] [--public-origin <https://host>]
       seatd-web link [--root <path>] [--role <role>] [--control]
       seatd-web revoke [--root <path>]

The server binds loopback by default. Use a private HTTPS reverse proxy for remote access.
Invitations expire in 60 seconds and work once. Watch is the default; --control permits input
subject to the selected daemon role. Revoke closes browser viewers and preserves every seat.`;

const DEFAULT_WEB_PORT = 8789;
const MAX_TCP_PORT = 65_535;
/** A configured role's name as the daemon reads one: a lowercase letter, then up to 31 letters, digits and `-`. */
const ROLE_NAME = /^[a-z][a-z0-9-]{0,31}$/u;
/**
 * The principal kinds that are not configured roles, so the daemon refuses them as role names. A copy of
 * RESERVED_ROLE_NAMES in apps/feature-daemon/src/kernel/principal.ts, since no package holds it; `host` stays out,
 * because `host.token` is the host's own token, which a browser link may use.
 */
const NOT_ROLE_NAMES: ReadonlySet<string> = new Set(["seat", "attach"]);

/**
 * A daemon token a browser link may use: the host's, or a configured role's. The command line and the management
 * socket both hold a role to it, so a name one accepts the other never refuses.
 */
function isWebRole(role: string): boolean {
  return ROLE_NAME.test(role) && !NOT_ROLE_NAMES.has(role);
}

function actionOf(word: string): WebOptions["action"] {
  if (word === "serve" || word === "link" || word === "revoke") {
    return word;
  }
  if (["help", "--help", "-h"].includes(word)) {
    return "help";
  }
  throw new Error(WEB_USAGE);
}

function flagsOf(action: WebOptions["action"]): readonly string[] {
  if (action === "serve") {
    return ["--root", "--hostname", "--port", "--public-origin"];
  }
  if (action === "link") {
    return ["--root", "--role"];
  }
  return ["--root"];
}

function readFlags(input: { action: WebOptions["action"]; args: readonly string[] }): {
  values: ReadonlyMap<string, string>;
  isControl: boolean;
} {
  const values = new Map<string, string>();
  let isControl = false;
  let index = 0;
  while (index < input.args.length) {
    const flag = input.args[index];
    index += 1;
    if (flag === "--control" && input.action === "link" && !isControl) {
      isControl = true;
    } else {
      if (flag === undefined || !flagsOf(input.action).includes(flag) || values.has(flag)) {
        throw new Error(WEB_USAGE);
      }
      const value = input.args[index];
      index += 1;
      if (value === undefined || value === "") {
        throw new Error(`${flag} needs a value`);
      }
      values.set(flag, value);
    }
  }
  return { values, isControl };
}

function originOf(text: string): string {
  const origin = new URL(text);
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    origin.username !== "" ||
    origin.password !== "" ||
    origin.pathname !== "/" ||
    origin.search !== "" ||
    origin.hash !== ""
  ) {
    throw new Error("--public-origin must be an HTTP(S) origin");
  }
  return origin.origin;
}

function parseWebOptions(args: readonly string[]): WebOptions {
  const [word = "help", ...rest] = args;
  const action = actionOf(word);
  const { values, isControl } = readFlags({ action, args: rest });
  const root = values.get("--root");
  if (root !== undefined && !root.startsWith("/")) {
    throw new Error("--root must be an absolute path");
  }
  const port = Number(values.get("--port") ?? String(DEFAULT_WEB_PORT));
  if (!Number.isInteger(port) || port < 1 || port > MAX_TCP_PORT) {
    throw new Error("--port must be from 1 to 65535");
  }
  const publicOrigin = originOf(values.get("--public-origin") ?? `http://127.0.0.1:${port}`);
  const role = values.get("--role") ?? "host";
  if (!isWebRole(role)) {
    throw new Error("--role must name a daemon token role");
  }
  return {
    action,
    root,
    hostname: values.get("--hostname") ?? "127.0.0.1",
    port,
    publicOrigin,
    role,
    isControl,
  };
}

export { DEFAULT_WEB_PORT, isWebRole, parseWebOptions, WEB_USAGE, type WebOptions };
