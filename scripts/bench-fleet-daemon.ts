import { SHUTDOWN_DEADLINE_MS } from "../apps/feature-daemon/src/features/daemon/daemon.types.ts";
import { describeFailure } from "../packages/client/src/client-failure.ts";
import { createSeatdClient, type SeatdClient } from "../packages/client/src/seatd-client.ts";
import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import { TEMP_FOLDER } from "./environment.ts";
import { runCommand } from "./systemd-acceptance/systemd-scope-rig.ts";

const DAEMON = Bun.fileURLToPath(new URL("../apps/feature-daemon/src/main.ts", import.meta.url));
// A daemon that has not published its token this long after it started is not going to.
const STARTUP_MS = 45_000;
// The daemon ends itself within SHUTDOWN_DEADLINE_MS of a stop signal; the run waits that and this margin more.
const EXIT_MARGIN_MS = 5000;
const EXIT_GRACE_MS: number = SHUTDOWN_DEADLINE_MS + EXIT_MARGIN_MS;
const POLL_MS = 100;

interface PrivateDaemon {
  readonly home: string;
  /** The daemon's own process, whose cost a benchmark reads. */
  readonly pid: number;
  connect(): Promise<SeatdClient>;
}

function startDaemon(
  program: readonly string[],
  place: {
    readonly home: string;
    readonly root: string;
    readonly settings: Readonly<Record<string, string>>;
  },
): Bun.Subprocess {
  const { home, root, settings } = place;
  // No inherited seat, login, service notification settings, profiles, or detached holder: only what the
  // benchmark sets.
  const env = Object.fromEntries([
    ["HOME", home],
    ["PATH", "/usr/bin:/bin"],
    [SEATD_VARIABLE.root.current, root],
    [SEATD_VARIABLE.terminalHolder.current, "off"],
    ["XDG_RUNTIME_DIR", Bun.env.XDG_RUNTIME_DIR],
    ["DBUS_SESSION_BUS_ADDRESS", Bun.env.DBUS_SESSION_BUS_ADDRESS],
    ...Object.entries(settings),
  ]);
  return Bun.spawn([...program], { cwd: home, env, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
}

function isRunning(daemon: Bun.Subprocess): boolean {
  return daemon.exitCode === null && daemon.signalCode === null;
}

/**
 * Ends on the daemon's own events: its token appears, or it exits. A daemon that does neither fails the start
 * once `startupMs` has passed, and the caller's `finally` ends it.
 */
async function awaitToken(
  daemon: Bun.Subprocess,
  root: string,
  wait: { readonly signal: AbortSignal; readonly limitMs: number; readonly deadline: number },
): Promise<string> {
  wait.signal.throwIfAborted();
  if (!isRunning(daemon)) {
    throw new Error(`Private daemon exited during startup: ${daemon.signalCode ?? daemon.exitCode}`);
  }
  // A fresh root publishes the token after binding. A BunFile probed before creation caches size zero.
  const file = Bun.file(`${root}/host.token`);
  if (await file.exists()) {
    return (await file.text()).trim();
  }
  if (Date.now() >= wait.deadline) {
    throw new Error(`Private daemon (pid ${daemon.pid}) published no host token in ${wait.limitMs} ms`);
  }
  await Bun.sleep(POLL_MS);
  return awaitToken(daemon, root, wait);
}

/**
 * Asks the daemon to stop and waits for it to exit, no longer than `graceMs`. One that has not exited by then is
 * killed, which no process can ignore, and the answer says so: the run fails with what it waited for.
 */
async function endDaemon(daemon: Bun.Subprocess, graceMs: number): Promise<Error | undefined> {
  if (!isRunning(daemon)) {
    return undefined;
  }
  daemon.kill("SIGTERM");
  let lapse: Timer | undefined;
  const lapsed = new Promise<"lapsed">((resolve) => {
    lapse = setTimeout(() => resolve("lapsed"), graceMs);
  });
  const outcome = await Promise.race([daemon.exited.then(() => "exited" as const), lapsed]);
  clearTimeout(lapse);
  if (outcome === "exited") {
    return undefined;
  }
  daemon.kill("SIGKILL");
  await daemon.exited;
  return new Error(
    `Private daemon (pid ${daemon.pid}) did not exit within its ${SHUTDOWN_DEADLINE_MS} ms shutdown deadline ` +
      `after SIGTERM (waited ${graceMs} ms); ended by SIGKILL. A daemon that outlives its deadline is a product defect.`,
  );
}

interface DaemonOptions {
  /** The program that serves, the source daemon unless a test gives a stand-in. */
  readonly program?: readonly string[];
  readonly startupMs?: number;
  readonly exitGraceMs?: number;
  /** Daemon variables the benchmark sets, such as a seat ceiling above the host's default. */
  readonly settings?: Readonly<Record<string, string>>;
}

function connectorOf(
  root: string,
  token: string,
  session: { readonly signal: AbortSignal; readonly clients: SeatdClient[] },
): () => Promise<SeatdClient> {
  return async (): Promise<SeatdClient> => {
    session.signal.throwIfAborted();
    const result = await createSeatdClient({ socketPath: `${root}/seatd.sock`, token });
    if (!result.ok) {
      throw new Error(`Private daemon handshake failed: ${describeFailure(result.error)}`);
    }
    session.clients.push(result.value);
    return result.value;
  };
}

/** Stops the daemon when the caller aborts, and kills it if this process exits with it still running. */
function watchDaemon(daemon: Bun.Subprocess, signal: AbortSignal): () => void {
  const stop = (): void => {
    if (isRunning(daemon)) {
      daemon.kill("SIGTERM");
    }
  };
  const abandon = (): void => {
    if (isRunning(daemon)) {
      daemon.kill("SIGKILL");
    }
  };
  process.on("exit", abandon);
  signal.addEventListener("abort", stop);
  return (): void => {
    signal.removeEventListener("abort", stop);
    process.off("exit", abandon);
  };
}

interface Measurement<Report> {
  readonly limitMs: number;
  measure(instance: PrivateDaemon): Promise<Report>;
}

type Settled<Value> =
  | { readonly isOk: true; readonly value: Value }
  | { readonly isOk: false; readonly error: unknown };

async function settled<Value>(work: Promise<Value>): Promise<Settled<Value>> {
  try {
    return { isOk: true, value: await work };
  } catch (error) {
    return { isOk: false, error };
  }
}

async function startAndMeasure<Report>(
  daemon: Bun.Subprocess,
  session: { readonly home: string; readonly signal: AbortSignal; readonly clients: SeatdClient[] },
  options: Measurement<Report>,
): Promise<Report> {
  const { home, signal, clients } = session;
  const root = `${home}/state`;
  const { limitMs } = options;
  const token = await awaitToken(daemon, root, { signal, limitMs, deadline: Date.now() + limitMs });
  return options.measure({ home, pid: daemon.pid, connect: connectorOf(root, token, { signal, clients }) });
}

async function serve<Report>(
  home: string,
  signal: AbortSignal,
  measure: (instance: PrivateDaemon) => Promise<Report>,
  options: DaemonOptions,
): Promise<{ report: Report; daemon: Bun.Subprocess }> {
  const clients: SeatdClient[] = [];
  const program = options.program ?? [process.execPath, "--no-env-file", DAEMON];
  const daemon = startDaemon(program, { home, root: `${home}/state`, settings: options.settings ?? {} });
  const unwatch = watchDaemon(daemon, signal);
  const limitMs = options.startupMs ?? STARTUP_MS;
  const outcome = await settled(startAndMeasure(daemon, { home, signal, clients }, { limitMs, measure }));
  for (const client of clients) {
    client.close();
  }
  const stuck = await endDaemon(daemon, options.exitGraceMs ?? EXIT_GRACE_MS);
  unwatch();
  let cause: unknown;
  if (!outcome.isOk) {
    cause = outcome.error;
  }
  if (stuck !== undefined) {
    throw new Error(stuck.message, { cause });
  }
  if (!outcome.isOk) {
    throw outcome.error;
  }
  return { report: outcome.value, daemon };
}

export async function withDaemon<Report>(
  signal: AbortSignal,
  measure: (instance: PrivateDaemon) => Promise<Report>,
  options: DaemonOptions = {},
): Promise<{ report: Report; daemon: Bun.Subprocess }> {
  // Keep even the per-seat inbox sockets inside the macOS Unix address limit.
  const home = (await runCommand(["mktemp", "-d", `${TEMP_FOLDER}/sfb.XXXXXXXX`])).trim();
  try {
    signal.throwIfAborted();
    return await serve(home, signal, measure, options);
  } finally {
    await runCommand(["/bin/rm", "-rf", "--", home]);
  }
}
