import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";

/*
 * The pure half of the Linux no-new-privileges escape but the hand-off (37-splice-bundled-seatd.md section 6.2):
 * after Claude Desktop's in-app restart, a launch can carry `NoNewPrivs: 1`, which no process can clear for
 * itself, while a transient service started by the user's manager does not inherit it. So the launcher runs
 * itself again through `systemd-run --user`.
 *
 * The environment crosses in a folder of files (`pipe-escape-handoff.policy.ts`), never in words. Passing a
 * value by name alone (`-E NAME`, read by `systemd-run` out of its own environment) is a systemd 250 spelling:
 * Ubuntu 22.04's 249 puts the word into `Environment=` unchanged, and its manager refuses an entry with no `=`;
 * and `-E NAME=VALUE` would put every value, the desktop key first, into `ps` and `/proc/<pid>/cmdline`. So the
 * launcher sets one variable to the folder's path, a path being no secret, and the run inside takes the
 * environment from there.
 */

/**
 * The variable the escape adds. In the run inside the service it holds the hand-off folder's path, whose files
 * that run settles before anything else; its presence alone is what stops a second escape.
 */
const ESCAPE_MARKER: string = SEATD_VARIABLE.pipeEscaped.current;

const STATUS_NAME = "NoNewPrivs:";
const PERCENT_ESCAPE = /%(?<hex>[0-9A-Fa-f]{2})/gu;

/** The launcher itself, as it is run again: its executable and the words that follow it before the launch's own. */
interface SelfCommand {
  readonly path: string;
  readonly leadingArgs: readonly string[];
}

/** What `escapeArgvOf` is given: the escape's program, its unit, the hand-off folder, the self and the words. */
interface EscapeArgvInput {
  readonly systemdRun: string;
  readonly unit: string;
  readonly handoffDir: string;
  readonly self: SelfCommand;
  readonly args: readonly string[];
}

type EscapeEnv = Readonly<Record<string, string | undefined>>;

/**
 * Whether a `/proc/self/status` text carries the bit. Only an exact `1` sets it: a `0`, no line at all, or a
 * value the kernel would never write all read as clear, so a status that cannot be read never escapes.
 */
function hasNoNewPrivs(statusText: string): boolean {
  for (const line of statusText.split("\n")) {
    if (line.startsWith(STATUS_NAME)) {
      return line.slice(STATUS_NAME.length).trim() === "1";
    }
  }
  return false;
}

/** A folder path without its trailing separators, so words built under it carry exactly one. */
function trimmedBaseOf(path: string): string {
  let base = path;
  while (base.endsWith("/")) {
    base = base.slice(0, -1);
  }
  return base;
}

/**
 * The environment `systemd-run` itself starts with: every set value of the launch's, with the marker added as
 * the hand-off folder's path. Built from entries, not by assignment, so a name like `__proto__` stays a name.
 */
function escapeEnvOf(env: EscapeEnv, handoffDir: string): Record<string, string> {
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) {
      entries.push([name, value]);
    }
  }
  entries.push([ESCAPE_MARKER, handoffDir]);
  return Object.fromEntries(entries);
}

/** A bus address value with its `%xx` escapes read as the UTF-8 bytes they spell. */
function unescapeAddressValue(value: string): string {
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  let last = 0;
  for (const match of value.matchAll(PERCENT_ESCAPE)) {
    bytes.push(...encoder.encode(value.slice(last, match.index)));
    bytes.push(Number.parseInt(match.groups?.hex ?? "", 16));
    last = match.index + match[0].length;
  }
  bytes.push(...encoder.encode(value.slice(last)));
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The `path=` of one `unix:` bus address, unescaped; undefined for an abstract socket, which has no file. */
function busPathOf(address: string): string | undefined {
  if (!address.startsWith("unix:")) {
    return undefined;
  }
  for (const part of address.slice("unix:".length).split(",")) {
    if (part.startsWith("path=")) {
      const path = unescapeAddressValue(part.slice("path=".length));
      if (path.length > 0) {
        return path;
      }
      return undefined;
    }
  }
  return undefined;
}

/**
 * The sockets the user's manager may be reached at, as this environment names them: the session bus address's
 * path, then the runtime folder's bus and the manager's own socket beside it. Each is a file to look at, in
 * order, without speaking to it.
 */
function busSocketPathsOf(env: EscapeEnv): readonly string[] {
  const paths: string[] = [];
  const address = env.DBUS_SESSION_BUS_ADDRESS ?? "";
  for (const part of address.split(";")) {
    const path = busPathOf(part.trim());
    if (path !== undefined && !paths.includes(path)) {
      paths.push(path);
    }
  }
  const runtime = trimmedBaseOf(env.XDG_RUNTIME_DIR ?? "");
  if (runtime.length > 0) {
    for (const path of [`${runtime}/bus`, `${runtime}/systemd/private`]) {
      if (!paths.includes(path)) {
        paths.push(path);
      }
    }
  }
  return paths;
}

/**
 * Whether the environment names a bus this launcher cannot look at: an abstract socket, a TCP address, or any
 * other form with no file to stat. Such a bus is there to be tried, not refused for want of a look at it; the
 * start's own outcome, read off the ready file, is the authority on whether the manager answered.
 */
function hasUnverifiableBusAddress(env: EscapeEnv): boolean {
  const address = env.DBUS_SESSION_BUS_ADDRESS ?? "";
  for (const part of address.split(";")) {
    const named = part.trim();
    if (named.length > 0 && busPathOf(named) === undefined) {
      return true;
    }
  }
  return false;
}

/** The escape unit's name, after the launcher that asked for it. */
function unitNameOf(pid: number): string {
  return `seatd-pipe-${pid}`;
}

/**
 * One word as systemd's own expansion must see it: `systemd-run` expands `$VAR` in the command's words from the
 * service's environment, and `--expand-environment=no` needs systemd 254, newer than the oldest target's 249.
 * Writing each `$` as `$$` is the portable spelling of a literal one, so the program's words reach it unchanged.
 */
function literalWordOf(word: string): string {
  // A replacer function, not the string "$$": in a replacement string `$$` spells one literal `$`.
  return word.replaceAll("$", (): string => "$$");
}

/**
 * The `systemd-run` argv of the escape: a piped, waited-for user service in the caller's own folder, setting
 * only the marker to the hand-off folder's path, running the launcher itself on the launch's words. No forwarded
 * value is ever one of these words. The executable goes in exactly as it stands, never doubled: `systemd-run`
 * puts the first word in `ExecStart`'s path place, which the manager runs as it stands and never expands (only
 * the argument words are expanded), so doubling there would name a file that is not there, as a `bun$local`
 * would become `bun$$local`. On Linux the path is `/proc/<pid>/exe`, which carries no `$` in any case.
 */
function escapeArgvOf(input: EscapeArgvInput): readonly string[] {
  const argv: string[] = [
    input.systemdRun,
    "--user",
    "--pipe",
    "--wait",
    "--quiet",
    "--collect",
    "--same-dir",
    "--service-type=exec",
    "--slice=app-seatd.slice",
    `--unit=${input.unit}`,
    "-E",
    `${ESCAPE_MARKER}=${input.handoffDir}`,
    "--",
    input.self.path,
  ];
  for (const word of [...input.self.leadingArgs, ...input.args]) {
    argv.push(literalWordOf(word));
  }
  return argv;
}

export type { EscapeArgvInput, EscapeEnv, SelfCommand };
export {
  busSocketPathsOf,
  ESCAPE_MARKER,
  escapeArgvOf,
  escapeEnvOf,
  hasNoNewPrivs,
  hasUnverifiableBusAddress,
  trimmedBaseOf,
  unitNameOf,
};
