import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";

/*
 * One isolated daemon started from source, with no terminal holder, on a place of its own under /tmp: a HOME, and a
 * root that is either named with SEATD_ROOT or left to the default under that HOME. Its log is its stderr, one JSON
 * line per entry. Nothing in it reaches the live fleet's daemon, its root or seatd.service: every variable that could
 * point at another root, principal or service manager is left out of its environment.
 */

const ROOT = Bun.fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");
const FOREIGN = /^(?:SEATD_|TORAD_|NOTIFY_SOCKET$|WATCHDOG_|INVOCATION_ID$|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/u;
const WAIT_MS = 15_000;
const POLL_MS = 100;

/** Of a UUID in a folder name: the path must stay short enough for `seatd-pipe` to keep its streams under it. */
const NAME_LENGTH = 8;

/** Where a daemon runs: its HOME, and its root, named or the default one under that HOME. */
interface PlainPlace {
  readonly dir: string;
  readonly home: string;
  readonly root: string;
  readonly isRootNamed: boolean;
}

/** One line of a daemon's log, with the fields the tests here read. */
interface LogLine {
  readonly pid?: number;
  readonly level?: string;
  readonly message?: string;
  readonly lateMs?: number;
  readonly verbs?: Readonly<Record<string, number>>;
  readonly watchdogLimitMs?: number;
  readonly watchdogShare?: number;
}

interface PlainDaemon {
  readonly place: PlainPlace;
  readonly pid: number;
  readonly host: SeatdClient;
  readonly socketPath: string;
  readonly token: string;
  logLines(): Promise<LogLine[]>;
  /** SIGKILL, so nothing of the daemon's own stop runs. */
  kill(): Promise<void>;
  /** Ends the daemon: continued if it was stopped, then SIGTERM. */
  close(): Promise<void>;
}

async function made(command: readonly string[]): Promise<void> {
  if ((await Bun.spawn([...command]).exited) !== 0) {
    throw new Error(`${command.join(" ")} failed`);
  }
}

/** A fresh place: `private` names a root of its own; `default` leaves the daemon to find $HOME/.local/state/seatd. */
async function plainPlace(kind: "private" | "default"): Promise<PlainPlace> {
  const dir = `/tmp/seatd-plain-${crypto.randomUUID().slice(0, NAME_LENGTH)}`;
  const home = `${dir}/home`;
  let root = `${dir}/root`;
  if (kind === "default") {
    root = `${home}/.local/state/seatd`;
  }
  // The journal refuses a group-writable ancestor even when the root itself is private.
  await made(["mkdir", "-m", "700", dir]);
  await made(["mkdir", "-p", home]);
  await made(["mkdir", "-m", "700", "-p", root]);
  return { dir, home, root, isRootNamed: kind === "private" };
}

async function removePlace(place: PlainPlace | undefined): Promise<void> {
  if (place !== undefined) {
    await Bun.spawn(["rm", "-rf", "--", place.dir]).exited;
  }
}

async function logLinesOf(path: string): Promise<LogLine[]> {
  let text = "";
  try {
    text = await Bun.file(path).text();
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  return text
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line): LogLine => JSON.parse(line));
}

async function connect(place: PlainPlace, logPath: string): Promise<{ host: SeatdClient; token: string }> {
  const deadline = Date.now() + WAIT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    let token = "";
    try {
      token = (await Bun.file(`${place.root}/host.token`).text()).trim();
    } catch (error: unknown) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
      lastError = error;
    }
    if (token.length > 0) {
      const connected = await createSeatdClient({ socketPath: `${place.root}/seatd.sock`, token });
      if (connected.ok) {
        return { host: connected.value, token };
      }
      lastError = connected.error;
    }
    await Bun.sleep(POLL_MS);
  }
  const log = await Bun.file(logPath)
    .text()
    .catch((error: unknown) => `(could not read daemon log: ${String(error)})`);
  throw new Error(`the isolated daemon did not answer: ${log}`, { cause: lastError });
}

/** Boots the daemon on `place`, with `settings` among its variables. */
async function bootPlainDaemon(
  place: PlainPlace,
  settings: Readonly<Record<string, string>> = {},
  entry = "src/main.ts",
): Promise<PlainDaemon> {
  const named: [string, string][] = [];
  if (place.isRootNamed) {
    named.push(["SEATD_ROOT", place.root]);
  }
  const env: Record<string, string> = Object.fromEntries([
    ...Object.entries(Bun.env).filter(
      (pair): pair is [string, string] => pair[1] !== undefined && !FOREIGN.test(pair[0]),
    ),
    ["HOME", place.home],
    ["SEATD_TERMINAL_HOLDER", "off"],
    ...named,
    ...Object.entries(settings),
  ]);
  const logPath = `${place.dir}/daemon-${crypto.randomUUID()}.log`;
  const child = Bun.spawn([process.execPath, `${ROOT}/apps/feature-daemon/${entry}`], {
    cwd: ROOT,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(logPath),
  });
  const end = async (signal: "SIGKILL" | "SIGTERM"): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGCONT");
      child.kill(signal);
    }
    await child.exited;
  };
  try {
    const { host, token } = await connect(place, logPath);
    return {
      place,
      pid: child.pid,
      host,
      token,
      socketPath: `${place.root}/seatd.sock`,
      logLines: (): Promise<LogLine[]> => logLinesOf(logPath),
      kill: async (): Promise<void> => {
        host.close();
        await end("SIGKILL");
      },
      close: async (): Promise<void> => {
        host.close();
        await end("SIGTERM");
      },
    };
  } catch (error) {
    await end("SIGKILL");
    throw error;
  }
}

/** Failure-injection fixtures drop only the writer while the PTY transport stays alive. */
export function bootTransportDaemon(
  place: PlainPlace,
  settings: Readonly<Record<string, string>>,
): Promise<PlainDaemon> {
  return bootPlainDaemon(place, settings, "e2e/_transport-only.ts");
}

export type { LogLine, PlainDaemon, PlainPlace };
export { bootPlainDaemon, plainPlace, removePlace };
