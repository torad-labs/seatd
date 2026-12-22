import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Cleanups } from "./_cleanups.ts";

/* What the tests that run the daemon's own entry as a process share: starting it, and waiting on what it does. */

const STEP_MS = 50;
/** What a start or a stop may take on a loaded host. */
const WAIT_MS = 30_000;

function pathWith(binDir: string | undefined): string {
  if (binDir === undefined) {
    return "/usr/bin:/bin";
  }
  return `${binDir}:/usr/bin:/bin`;
}

function heldSetting(isHeld: boolean): [string, string][] {
  if (isHeld) {
    return [];
  }
  return [[SEATD_VARIABLE.terminalHolder.current, "off"]];
}

/** Looks every STEP_MS until `probe` answers, and fails with `what` when WAIT_MS passes. */
export async function becomes<Value>(
  what: string,
  probe: () => Promise<Value | undefined> | Value | undefined,
): Promise<Value> {
  const until = performance.now() + WAIT_MS;
  for (;;) {
    const found = await probe();
    if (found !== undefined) {
      return found;
    }
    if (performance.now() > until) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await Bun.sleep(STEP_MS);
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH is a process that is gone; anything else (EPERM) is a process there, not ours to signal.
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

/** Ends a process by its pid when it is still there, once the test is over. */
export function endAtTheEnd(cleanups: Cleanups, pid: number): void {
  cleanups.add((): void => {
    if (isAlive(pid)) {
      process.kill(pid, "SIGKILL");
    }
  });
}

/**
 * Runs `entry` as the daemon over `root`, ended by its handle when the test is over. With no `holder` the seats run in
 * the daemon's own terminals; given one, the daemon finds the holder a test started on the root.
 */
export function daemonOver(
  entry: string,
  place: {
    readonly root: string;
    readonly home: string;
    readonly cleanups: Cleanups;
    readonly isHeld?: boolean;
    /** A folder searched for programs ahead of the system's. */
    readonly binDir?: string;
    /** Variables the daemon starts with beside those, laid over them. */
    readonly settings?: Readonly<Record<string, string>>;
  },
): Bun.Subprocess<"ignore", "ignore", "pipe"> {
  const child = Bun.spawn([process.execPath, "--no-env-file", entry], {
    cwd: place.home,
    env: Object.fromEntries([
      ["HOME", place.home],
      ["PATH", pathWith(place.binDir)],
      [SEATD_VARIABLE.root.current, place.root],
      ...heldSetting(place.isHeld === true),
      ["XDG_RUNTIME_DIR", Bun.env.XDG_RUNTIME_DIR],
      ["DBUS_SESSION_BUS_ADDRESS", Bun.env.DBUS_SESSION_BUS_ADDRESS],
      ...Object.entries(place.settings ?? {}),
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  place.cleanups.add((): void => {
    child.kill("SIGKILL");
  });
  return child;
}

/** A client of the daemon on `root`, by the token it wrote as it started: read at each try, since a restart writes another. */
export async function connectedTo(root: string): Promise<SeatdClient> {
  return await becomes("the daemon's answer", async (): Promise<SeatdClient | undefined> => {
    const file = Bun.file(`${root}/host.token`);
    if (!(await file.exists())) {
      return undefined;
    }
    const token = (await file.text()).trim();
    const result = await createSeatdClient({ socketPath: `${root}/seatd.sock`, token });
    if (result.ok) {
      return result.value;
    }
    return undefined;
  });
}
