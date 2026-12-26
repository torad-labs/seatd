import { afterEach, expect, test } from "@seatd/host/_linux-tests";
import { createCleanups } from "./_cleanups.ts";
import { childEnvironment, LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { DESKTOP_FIRST } from "./_pipe-desktop.ts";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";
import { becomes, isAlive } from "./_real-daemon.ts";

/*
 * A pipe seat killed while `seatd-pipe` switches its program for another model's, on real scopes under an isolated
 * daemon started from source. The launcher runs outside the seat, so no kill reaches it, and it starts the next program
 * whatever the kill did. That program has to end, even once the seat's name is another seat's.
 */

const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const SEAT = "desk";
const EXECUTABLE = "755";
/** The seat's program: notes its pid, and when it is told to end takes a moment to, so that a kill lands meanwhile. */
const PROGRAM = `#!/bin/sh
echo $$ > pid
sleep 1000 &
trap 'touch told; sleep 1; kill $!; exit 0' TERM
wait
`;
/** The program the switch starts: runs until it is ended, its own path always among its arguments. */
const NEXT_PROGRAM = `#!/bin/sh
exec tail -f "$0"
`;
const LAUNCH_ARGS = ["--input-format", "stream-json", "--session-id=5e55a0f0-0000-4000-8000-000000000001"];
const SET_MODEL =
  '{"type":"control_request","request_id":"req-1","request":{"subtype":"set_model","model":"other--model"}}';

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** A seat whose launcher has told its program to end for the next one, the daemon, and the seat's programs that run now. */
interface Switching {
  readonly daemon: PlainDaemon;
  readonly launcher: Bun.Subprocess<"pipe", "pipe", "pipe">;
  running(): Promise<readonly number[]>;
}

async function programAt(path: string, script: string): Promise<void> {
  await Bun.write(path, script);
  await Bun.spawn(["chmod", EXECUTABLE, path]).exited;
}

async function switching(): Promise<Switching> {
  const place = await plainPlace("private");
  cleanups.add(() => removePlace(place));
  // Named `claude`, so that Claude's profile, and the route added to it, are the program's.
  const [program, next] = [`${place.home}/claude`, `${place.home}/next`];
  await programAt(program, PROGRAM);
  await programAt(next, NEXT_PROGRAM);
  const route = { prefix: "other--", translator: next, standInFlag: "--stands-in-for" };
  await Bun.write(
    `${place.root}/harness-profiles.json`,
    JSON.stringify([{ provider: "claude", pipeModelSwitches: [route] }]),
  );
  const daemon = await bootPlainDaemon(place);
  cleanups.add(() => daemon.close());
  const launcher = Bun.spawn([process.execPath, PIPE_ENTRY, "--name", SEAT, "--", program, ...LAUNCH_ARGS], {
    cwd: place.home,
    env: childEnvironment({}, place.root),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.add(() => launcher.kill("SIGKILL"));
  // Found by their command lines: a program ended as it starts never gets to note its own pid.
  const running = async (): Promise<readonly number[]> => {
    const first = Bun.file(`${place.home}/pid`);
    let noted = "";
    if (await first.exists()) {
      noted = await first.text();
    }
    const found = await Bun.$`pgrep -f -- ${next}`.nothrow().quiet();
    // 1 is pgrep's answer that none matched; anything above it is a search that failed.
    if (found.exitCode > 1) {
      throw new Error(`pgrep exited ${String(found.exitCode)}: ${found.stderr.toString()}`);
    }
    return [noted, ...found.text().split("\n")].filter(Boolean).map(Number).filter(isAlive);
  };
  cleanups.add(async () => {
    for (const pid of await running()) {
      process.kill(pid, "SIGKILL");
    }
  });
  await becomes("the seat to run", async () => (await rowPid(daemon)) !== undefined || undefined);
  launcher.stdin.write(`${DESKTOP_FIRST}\n${SET_MODEL}\n`);
  await launcher.stdin.flush();
  await becomes(
    "the program to be told to end",
    async () => (await Bun.file(`${place.home}/told`).exists()) || undefined,
  );
  return { daemon, launcher, running };
}

/** Settles once the launcher has ended, as it does once no program of its seat runs. */
async function endOf(launcher: Switching["launcher"]): Promise<void> {
  await becomes("the launcher to end", () => launcher.exitCode ?? launcher.signalCode ?? undefined);
}

async function rowPid(daemon: PlainDaemon): Promise<number | undefined> {
  return unwrap(await daemon.host.list()).seats.find((seat) => seat.seat === SEAT)?.pid;
}

test(
  "the program the launcher of a killed seat starts for the switch ends, and the launcher with it",
  async () => {
    const { daemon, launcher, running } = await switching();
    unwrap(await daemon.host.kill(SEAT));
    await endOf(launcher);
    expect(await running()).toEqual([]);
    await becomes(
      "the seat to leave the list",
      async () => (await rowPid(daemon)) === undefined || undefined,
    );
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "it ends too once another seat has the killed seat's name, and that seat runs on",
  async () => {
    const { daemon, launcher, running } = await switching();
    unwrap(await daemon.host.kill(SEAT));
    const taken = await becomes("the seat's name to be free", async () => {
      const spawned = await daemon.host.spawn({
        seat: SEAT,
        provider: "/bin/cat",
        workDir: daemon.place.home,
      });
      if (spawned.ok) {
        return spawned.value;
      }
    });
    await endOf(launcher);
    expect(await running()).toEqual([]);
    expect(await rowPid(daemon)).toBe(taken.pid);
  },
  LONG_TEST_TIMEOUT_MS,
);
