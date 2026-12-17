import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import { createSocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import { installScript, realProgram } from "#adapters/systemd/_seat-scopes-host.ts";
import { createShutdownSignalsMemory } from "#features/daemon/shutdown-signals.memory.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { type DaemonConfig, loadDaemonConfig } from "./daemon-config.ts";
import { createDaemonRoot } from "./daemon-root.ts";
import { platformHost } from "./platform.ts";

/*
 * A daemon of this checkout in this process, on the host's real user manager with no terminal holder, whose seats
 * start through a folder of gated systemd programs, for the tests of a seat whose `systemd-run` has not asked for its
 * scope yet (`seat-stop-entering.integration.test.ts`).
 */

/** Longer than any stop of a scope takes (its 8 s timeout and the daemon's 2 s margin), so only a seat left stopping runs past it. */
const END_WAIT_MS = 20_000;
const SOCKET_WAIT_MS = 5000;
const POLL_MS = 25;
const SOCKET_PATH_BYTES = 108;

/** Programs whose `systemd-run` waits until `gate` exists, and whose `systemctl` makes `stopRan` after a stop. */
interface GatedSystemd {
  readonly folder: string;
  readonly gate: string;
  readonly stopRan: string;
}

/**
 * How the gate opens: by the daemon's first scope stop, once it has answered ("onStop"); by that stop too, which then
 * answers only once the leader has moved into its scope, so the daemon looks at a leader already inside after a stop
 * that found no unit ("moved"); or only by the test ("byTest").
 */
type GateOpening = "onStop" | "moved" | "byTest";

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
  let gate = `${folder}/opened`;
  if (opens !== "byTest") {
    gate = stopRan;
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
    `#!${shell}\necho $$ > "${folder}/leader-pid"\nwhile [ ! -e "${gate}" ]; do sleep 0.02; done\nexec "${realProgram("systemd-run")}" "$@"\n`,
  );
  return { folder, gate, stopRan };
}

/** The variables that reach this user's systemd, as this test's own process has them. */
const USER_BUS_VARIABLES = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

function configAt(rootDir: string, maxSeats: number): DaemonConfig {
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
      ["SEATD_TERMINAL_HOLDER", "off"],
      ["SEATD_MAX_SEATS", String(maxSeats)],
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

/** Runs `run` against a daemon of this checkout whose seats start through `binaries`, and ends the daemon. */
async function withDaemon(
  daemon: { readonly binaries: string; readonly maxSeats: number },
  run: (control: SeatdClient, watcher: SeatdClient) => Promise<void>,
): Promise<void> {
  const parsed = parseAbsolutePath(`/tmp/seatd-entering-${crypto.randomUUID()}`);
  if (!parsed.ok) {
    throw new Error("the root is not absolute");
  }
  const config = configAt(parsed.value, daemon.maxSeats);
  const signals = createShutdownSignalsMemory();
  try {
    await using root = await createDaemonRoot(config, {
      host: { ...platformHost(), lease: createSocketLeaseMemory(), service: createHostServiceMemory() },
      screenEngines: createMemoryScreenEngineFactory(),
      storage: "memory",
      signals,
      logger: createMemoryLogger(),
      systemdBinaryDirectories: [daemon.binaries],
    });
    const exited = root.run();
    const token = await tokenAt(config.hostTokenPath);
    const control = await connected(config, token);
    const watcher = await connected(config, token);
    try {
      await run(control, watcher);
    } finally {
      control.close();
      watcher.close();
      signals.raise("SIGTERM");
    }
    await exited;
  } finally {
    Bun.spawnSync(["rm", "-rf", parsed.value]);
  }
}

/** The seat's exit as its subscriber hears it, or a failure naming a seat still stopping once `END_WAIT_MS` passed. */
async function endOf(watcher: SeatdClient, seat: string): Promise<unknown> {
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
  try {
    return await Promise.race([heard, overdue]);
  } finally {
    clearTimeout(timer);
  }
}

export type { GatedSystemd };
export { END_WAIT_MS, endOf, gatedSystemd, POLL_MS, withDaemon };
