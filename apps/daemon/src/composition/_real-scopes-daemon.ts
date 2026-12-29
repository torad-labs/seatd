import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import { createSocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import { installScript, realProgram } from "#adapters/systemd/_seat-scopes-host.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { createShutdownSignalsMemory } from "#features/daemon/shutdown-signals.memory.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { type DaemonConfig, loadDaemonConfig } from "./daemon-config.ts";
import { createDaemonRoot } from "./daemon-root.ts";
import { platformHost } from "./platform.ts";

/*
 * A daemon of this checkout in this process, on the host's real user manager, with no terminal holder or one it starts
 * itself, whose seats start through a folder of gated systemd programs, for the tests of a seat whose `systemd-run` has
 * not asked for its scope yet (`seat-stop-entering.integration.test.ts`) and of a seat whose holder is lost
 * (`seat-stop-holder-lost.integration.test.ts`).
 */

/** Longer than any stop of a scope takes (its 8 s timeout and the daemon's 2 s margin), so only a seat left stopping runs past it. */
const END_WAIT_MS = 20_000;
const SOCKET_WAIT_MS = 5000;
const POLL_MS = 25;
const SOCKET_PATH_BYTES = 108;

/**
 * Programs whose `systemd-run` writes its arguments to `runArgv`, one to a line, and waits until `gate` exists, and
 * whose `systemctl` makes `stopRan` after a stop.
 */
interface GatedSystemd {
  readonly folder: string;
  readonly gate: string;
  readonly stopRan: string;
  readonly runArgv: string;
}

/**
 * How the gate opens: by the daemon's first scope stop, once it has answered ("onStop"); by that stop too, which then
 * answers only once the leader has moved into its scope, so the daemon looks at a leader already inside after a stop
 * that found no unit ("moved"); only by the test ("byTest"); or only by the test, with a launcher that ignores the
 * hangup of its terminal closing, so it outlives a holder that dies and enters its scope after ("lasting").
 */
type GateOpening = "onStop" | "moved" | "byTest" | "lasting";

/**
 * What `systemctl` runs after a stop: it marks that one ran, which opens a gate that opens on a stop, and where asked it
 * answers only once the leader's own record names a seat scope.
 */
function afterStop(paths: { readonly folder: string; readonly stopRan: string }, opens: GateOpening): string {
  if (opens !== "moved") {
    return `: > "${paths.stopRan}"`;
  }
  const leader = `$(cat "${paths.folder}/leader-pid")`;
  return [
    `: > "${paths.stopRan}"`,
    `pid=${leader}`,
    `while [ -e "/proc/$pid" ] && ! grep -q "/seatd-spawn-" "/proc/$pid/cgroup"; do sleep 0.01; done`,
  ].join("; ");
}

/** Gated programs in the empty `folder`, opened as `opens` says. */
async function gatedSystemd(folder: string, opens: GateOpening): Promise<GatedSystemd> {
  const stopRan = `${folder}/stop-ran`;
  const runArgv = `${folder}/run-argv`;
  let gate = stopRan;
  let hangup = "";
  if (opens === "byTest" || opens === "lasting") {
    gate = `${folder}/opened`;
  }
  if (opens === "lasting") {
    hangup = "trap '' HUP\n";
  }
  const shell = `${folder}/shell/systemd-run`;
  await Bun.write(shell, Bun.file(realProgram("sh")));
  await Bun.spawn(["chmod", "755", shell]).exited;
  await installScript(
    `${folder}/systemctl`,
    `#!/bin/sh\n"${realProgram("systemctl")}" "$@"\ncode=$?\nif [ "$2" = "stop" ]; then ${afterStop({ folder, stopRan }, opens)}; fi\nexit $code\n`,
  );
  await installScript(
    `${folder}/systemd-run`,
    `#!${shell}\n${hangup}echo $$ > "${folder}/leader-pid"\nprintf '%s\\n' "$@" > "${runArgv}"\nwhile [ ! -e "${gate}" ]; do sleep 0.02; done\nexec "${realProgram("systemd-run")}" "$@"\n`,
  );
  return { folder, gate, stopRan, runArgv };
}

/** The variables that reach this user's systemd, as this test's own process has them. */
const USER_BUS_VARIABLES = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

/** The daemon a test runs: where its seats' systemd programs are, how many seats it takes, and whether a holder holds them. */
interface DaemonShape {
  readonly binaries: string;
  readonly maxSeats: number;
  /** Whether the seats run in a terminal holder, which this daemon, run by no service manager, starts itself. */
  readonly isHeld?: boolean;
  /** Whether the seats may run with no systemd scope where `binaries` holds no `systemd-run`. */
  readonly isUncapped?: boolean;
}

/** The holder that answered the daemon last, by the pid its welcome gave. */
interface HolderSeen {
  holderPid(): number;
}

function configAt(rootDir: string, shape: DaemonShape): DaemonConfig {
  let holder = "off";
  if (shape.isHeld === true) {
    holder = "on";
  }
  let uncapped = "0";
  if (shape.isUncapped === true) {
    uncapped = "1";
  }
  const userBus = USER_BUS_VARIABLES.flatMap((name) => {
    const value = Bun.env[name];
    if (value === undefined) {
      return [];
    }
    return [[name, value] as const];
  });
  return loadDaemonConfig({
    env: Object.fromEntries([
      ["SEATD_ROOT", rootDir],
      ["HOME", rootDir],
      ["SEATD_TERMINAL_HOLDER", holder],
      ["SEATD_MAX_SEATS", String(shape.maxSeats)],
      ["SEATD_ALLOW_UNCAPPED", uncapped],
      ...userBus,
    ]),
    pid: process.pid,
    cwd: rootDir,
    execPath: process.execPath,
    hostMemoryBytes: undefined,
    serviceManager: { isManaged: false, ownVariables: [] },
    socketPathBytes: SOCKET_PATH_BYTES,
    findLegacyProof: () => ({ kind: "none" }),
    findUserRuntimeDir: () => undefined,
  });
}

async function tokenAt(path: string): Promise<string> {
  const deadline = Date.now() + SOCKET_WAIT_MS;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() > deadline) {
      throw new Error(`the daemon never wrote ${path}`);
    }
    await Bun.sleep(POLL_MS);
  }
  return (await Bun.file(path).text()).trim();
}

async function connected(config: DaemonConfig, token: string): Promise<SeatdClient> {
  const opened = await createSeatdClient({ socketPath: config.socketPath, token });
  if (!opened.ok) {
    throw new Error(`a client could not connect: ${JSON.stringify(opened.error)}`);
  }
  return opened.value;
}

function holderSeenIn(logger: MemoryLogger): HolderSeen {
  return {
    holderPid: (): number => {
      const welcomes = logger
        .lines()
        .filter((line) => line.message === "the terminal holder welcomed this daemon");
      const pid = welcomes.at(-1)?.fields?.holderPid;
      if (typeof pid !== "number") {
        throw new Error("no terminal holder welcomed the daemon");
      }
      return pid;
    },
  };
}

/** Ends every holder the daemon started on `rootDir` that still runs there: a holder outlives the daemon by design. */
function endHoldersOf(logger: MemoryLogger, rootDir: string): void {
  const signals = createProcessSignals({ facts: hostFacts() });
  const started = logger
    .lines()
    .filter((line) => line.message === "no terminal holder answered, so this daemon started one")
    .map((line) => line.fields?.pid)
    .filter((pid): pid is number => typeof pid === "number");
  for (const pid of started) {
    const life = signals.lifeOf(pid);
    // proc(5) files read as empty through Bun.file, which trusts their size of 0, so `cat` reads it.
    const environ = Bun.spawnSync(["cat", "--", `/proc/${pid}/environ`], {
      stderr: "ignore",
    }).stdout.toString();
    if (life.kind === "known" && environ.split("\0").includes(`SEATD_ROOT=${rootDir}`)) {
      signals.signal(life.value, "SIGKILL");
    }
  }
}

/** Runs `run` against a daemon of this checkout whose seats start through `binaries`, and ends the daemon. */
async function withDaemon(
  daemon: DaemonShape,
  run: (control: SeatdClient, watcher: SeatdClient, holder: HolderSeen) => Promise<void>,
): Promise<void> {
  const parsed = parseAbsolutePath(`/tmp/seatd-entering-${crypto.randomUUID()}`);
  if (!parsed.ok) {
    throw new Error("the root is not absolute");
  }
  const config = configAt(parsed.value, daemon);
  const signals = createShutdownSignalsMemory();
  const logger = createMemoryLogger();
  try {
    await using root = await createDaemonRoot(config, {
      host: { ...platformHost(), lease: createSocketLeaseMemory(), service: createHostServiceMemory() },
      screenEngines: createMemoryScreenEngineFactory(),
      storage: "memory",
      signals,
      logger,
      systemdBinaryDirectories: [daemon.binaries],
    });
    const exited = root.run();
    const token = await tokenAt(config.hostTokenPath);
    const control = await connected(config, token);
    const watcher = await connected(config, token);
    try {
      await run(control, watcher, holderSeenIn(logger));
    } finally {
      control.close();
      watcher.close();
      signals.raise("SIGTERM");
    }
    await exited;
  } finally {
    endHoldersOf(logger, parsed.value);
    Bun.spawnSync(["rm", "-rf", parsed.value]);
  }
}

/**
 * Subscribes to the seat's exit, then answers the wait for it: the exit as the subscriber hears it, or a failure naming
 * a seat still stopping once `END_WAIT_MS` passed.
 */
async function endHeard(watcher: SeatdClient, seat: string): Promise<{ readonly ended: Promise<unknown> }> {
  const subscribed = await watcher.subscribe(seat, { isExitDetailed: true });
  if (!subscribed.ok) {
    throw new Error(`could not subscribe to ${seat}: ${JSON.stringify(subscribed.error)}`);
  }
  const heard = (async (): Promise<unknown> => {
    for await (const event of watcher.events()) {
      if (event.kind === "exit" && event.seat === seat) {
        return event;
      }
    }
    throw new Error("the subscription ended before the seat did");
  })();
  const { promise: overdue, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => reject(new Error(`${seat} was still stopping, its program running`)),
    END_WAIT_MS,
  );
  return { ended: Promise.race([heard, overdue]).finally(() => clearTimeout(timer)) };
}

/** The seat's exit as its subscriber hears it, or a failure naming a seat still stopping once `END_WAIT_MS` passed. */
async function endOf(watcher: SeatdClient, seat: string): Promise<unknown> {
  const { ended } = await endHeard(watcher, seat);
  return await ended;
}

export type { GatedSystemd, HolderSeen };
export { END_WAIT_MS, endHeard, endOf, gatedSystemd, POLL_MS, withDaemon };
