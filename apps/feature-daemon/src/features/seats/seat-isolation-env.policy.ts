import { SEAT_TERMINAL_NAME } from "#kernel/seat-terminal-env.ts";
import { isSeatEnvKeyDelivered } from "./spawn-env.policy.ts";

const KEY = /^[a-zA-Z_][a-zA-Z_0-9]*$/u;
const CONTROL =
  /^(?:(?:HOME|PWD|OLDPWD|PATH|TMPDIR|TEMP|TMP|TERM|COLORTERM|LANG|PTY_SCOPE_ID|__proto__)$|(?:XDG|DBUS|SSH|GPG|SEATD|TORAD|OPENSHELL|LD|DYLD|BASH_FUNC)_)/u;
function isIsolatedEnvKey(name: string): boolean {
  return KEY.test(name) && !CONTROL.test(name);
}

const BASE_PATH = "/usr/local/bin:/usr/bin:/bin";
export function buildIsolatedEphemeralEnv(
  root: string,
  options: {
    readonly env: Readonly<Record<string, string>>;
    readonly denylist?: readonly string[] | undefined;
    readonly path?: string | undefined;
    readonly containmentVariables: readonly string[];
  },
): Readonly<Record<string, string>> {
  const search = options.path ?? BASE_PATH;
  if (search.split(":").some((part) => !part.startsWith("/") || part.includes("\0"))) {
    throw new Error("invalid_seat_path");
  }
  for (const name of Object.keys(options.env)) {
    if (!(isIsolatedEnvKey(name) && isSeatEnvKeyDelivered(name, options))) {
      throw new Error("forbidden_environment");
    }
  }
  return Object.fromEntries([
    ...Object.entries(options.env),
    ["PATH", search],
    ["HOME", `${root}/home`],
    ["PWD", `${root}/workspace`],
    ["TMPDIR", `${root}/tmp`],
    ["TEMP", `${root}/tmp`],
    ["TMP", `${root}/tmp`],
    ["XDG_CONFIG_HOME", `${root}/xdg/config`],
    ["XDG_CACHE_HOME", `${root}/xdg/cache`],
    ["XDG_DATA_HOME", `${root}/xdg/data`],
    ["XDG_STATE_HOME", `${root}/xdg/state`],
    ["TERM", SEAT_TERMINAL_NAME],
    ["COLORTERM", "truecolor"],
    ["LANG", "C.UTF-8"],
  ]);
}
