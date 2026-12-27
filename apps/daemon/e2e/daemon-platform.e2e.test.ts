import { expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";

/*
 * A daemon started on a Mac (.dev/plans/macos-support, milestone 10, which gave the daemon its last macOS adapter,
 * session containment) starts: it binds its socket, starts a terminal holder of its own, and says once which of its
 * caps the host cannot hold, since session containment holds none. Before 10 it stopped at its start, saying what
 * macOS lacked. A seat on a Mac is milestone 13's.
 */

const DAEMON_ENTRY = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));
/** How long a daemon may take to bind its socket on a loaded Mac, and how often it is looked for. */
const BIND_MS = 20_000;
const LOOK_MS = 100;
const START_TEST_MS = 40_000;
const CAPS_WARNING = "this host's containment cannot hold these caps";
const HOLDER_STARTED = "no terminal holder answered, so this daemon started one";

/** Waits until a socket is bound at `path`, or the time runs out; whether one is. */
async function appears(path: string, until: number): Promise<boolean> {
  // Bun.file's exists answers for a regular file, and a socket is none.
  if ((await Bun.spawn(["/bin/test", "-S", path]).exited) === 0) {
    return true;
  }
  if (performance.now() > until) {
    return false;
  }
  await Bun.sleep(LOOK_MS);
  return await appears(path, until);
}

/** The pid of the holder the daemon said it started, from its log lines. */
function holderPidIn(lines: readonly string[]): number | undefined {
  const line = lines.find((each) => each.includes(HOLDER_STARTED));
  if (line === undefined) {
    return undefined;
  }
  const record: unknown = JSON.parse(line);
  if (typeof record === "object" && record !== null && "pid" in record && typeof record.pid === "number") {
    return record.pid;
  }
  return undefined;
}

function stopHolderIfAlive(holder: number | undefined): unknown {
  if (holder === undefined) {
    return undefined;
  }
  try {
    process.kill(holder, "SIGTERM");
    return undefined;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return undefined;
    }
    return error;
  }
}

testsOn("darwin", () => {
  test(
    "a daemon started on a Mac binds its socket and says once which caps this host cannot hold",
    async () => {
      const place = `/tmp/seatd-platform-${crypto.randomUUID()}`;
      let holder: number | undefined;
      let primaryError: unknown;
      let teardownError: unknown;
      try {
        const child = Bun.spawn([process.execPath, DAEMON_ENTRY], {
          env: Object.fromEntries([
            ["PATH", "/usr/bin:/bin"],
            ["HOME", `${place}/home`],
            ["SEATD_ROOT", `${place}/root`],
          ]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const isBound = await appears(`${place}/root/seatd.sock`, performance.now() + BIND_MS);
        child.kill("SIGTERM");
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        const lines = `${stdout}\n${stderr}`.split("\n");
        holder = holderPidIn(lines);
        expect(isBound).toBe(true);
        expect(lines.filter((line) => line.includes(CAPS_WARNING))).toHaveLength(1);
      } catch (error: unknown) {
        primaryError = error;
        throw error;
      } finally {
        teardownError = stopHolderIfAlive(holder);
        await Bun.spawn(["/bin/rm", "-rf", place]).exited;
        if (teardownError !== undefined && primaryError !== undefined) {
          process.stderr.write(`daemon-platform holder stop failed after error: ${String(teardownError)}\n`);
        }
      }
      if (teardownError !== undefined) {
        throw teardownError;
      }
    },
    START_TEST_MS,
  );
});
