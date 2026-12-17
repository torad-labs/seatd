import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { testsOn } from "@seatd/host/_platform-tests";
import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import { createSocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import {
  canStartRealScopes,
  installScript,
  realProgram,
  scratchFolders,
} from "#adapters/systemd/_seat-scopes-host.ts";
import { createShutdownSignalsMemory } from "#features/daemon/shutdown-signals.memory.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { type DaemonConfig, loadDaemonConfig } from "./daemon-config.ts";
import { createDaemonRoot } from "./daemon-root.ts";
import { platformHost } from "./platform.ts";

/*
 * A Stop that reaches systemd before a seat's `systemd-run` has asked for its scope, on this host's real user manager:
 * `systemctl stop` finds no unit (exit 5) and the wrapper makes the scope and becomes the program afterwards. The
 * wrapper here is the host's own `systemd-run`, entered only once the daemon's stop of the scope has returned, so the
 * stop lands in that window every time, as it does by chance on a loaded host. The test waits on the seat's own end.
 */

const TEST_TIMEOUT_MS = 60_000;
/** Longer than any stop of a scope takes (its 8 s timeout and the daemon's 2 s margin), so only a seat left stopping runs past it. */
const END_WAIT_MS = 20_000;
const SOCKET_WAIT_MS = 5000;
const POLL_MS = 25;
const SOCKET_PATH_BYTES = 108;
const SEAT = "entering-1";

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();
afterAll(scratch.removeAll);

/** A folder whose `systemd-run` waits for the daemon's first scope stop, and whose `systemctl` says when one ran. */
async function gatedSystemd(): Promise<string> {
  const folder = await scratch.folderWith();
  const go = `${folder}/stop-ran`;
  await installScript(
    `${folder}/systemctl`,
    `#!/bin/sh\n"${realProgram("systemctl")}" "$@"\ncode=$?\nif [ "$2" = "stop" ]; then : > "${go}"; fi\nexit $code\n`,
  );
  await installScript(
    `${folder}/systemd-run`,
    `#!/bin/sh\nwhile [ ! -e "${go}" ]; do sleep 0.02; done\nexec "${realProgram("systemd-run")}" "$@"\n`,
  );
  return folder;
}

/** The variables that reach this user's systemd, as this test's own process has them. */
const USER_BUS_VARIABLES = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

function configAt(rootDir: string): DaemonConfig {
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
  binaries: string,
  run: (control: SeatdClient, watcher: SeatdClient) => Promise<void>,
): Promise<void> {
  const parsed = parseAbsolutePath(`/tmp/seatd-entering-${crypto.randomUUID()}`);
  if (!parsed.ok) {
    throw new Error("the root is not absolute");
  }
  const config = configAt(parsed.value);
  const signals = createShutdownSignalsMemory();
  try {
    await using root = await createDaemonRoot(config, {
      host: { ...platformHost(), lease: createSocketLeaseMemory(), service: createHostServiceMemory() },
      screenEngines: createMemoryScreenEngineFactory(),
      storage: "memory",
      signals,
      logger: createMemoryLogger(),
      systemdBinaryDirectories: [binaries],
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

/** Whether a process of that pid is alive, as kill(2) with no signal says. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

/** The program's pid, where it ran and wrote it; undefined where the stop ended the wrapper before it. */
async function programPid(mark: string): Promise<number | undefined> {
  const file = Bun.file(mark);
  if (!(await file.exists())) {
    return undefined;
  }
  return Number((await file.text()).trim());
}

testsOn("linux", () => {
  describe.skipIf(!canStartRealScopes())("a Stop that reaches systemd before the seat's scope exists", () => {
    test("leaves none of the seat's processes running, and the seat ends as stopped rather than staying in killing", async () => {
      const binaries = await gatedSystemd();
      const mark = `${binaries}/program-pid`;
      await withDaemon(binaries, async (control, watcher) => {
        const started = await control.start({
          seat: SEAT,
          provider: "/bin/sh",
          workDir: "/tmp",
          extraArgs: ["-c", `echo $$ > "${mark}"; exec sleep 600`],
        });
        if (!started.ok) {
          throw new Error(`the seat did not start: ${JSON.stringify(started.error)}`);
        }
        const ended = endOf(watcher, SEAT);
        expect((await control.kill(SEAT)).ok).toBe(true);
        expect(await ended).toMatchObject({ kind: "exit", seat: SEAT, end: "killed" });
        expect(isAlive(started.value.pid)).toBe(false);
        // The program may never have run; where it did, it is gone too.
        const program = await programPid(mark);
        expect(program !== undefined && isAlive(program)).toBe(false);
      });
    });
  });
});
