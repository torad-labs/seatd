import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { awaitSeatGone, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { EXIT_BAD_INVOCATION, jsonOf, seatdAt } from "./_cli.ts";
import { type BootedDaemon, refusalOf, unwrap } from "./_harness.ts";

/*
 * A signal sent to a seat's leader by name, as a real program receives it: a shell that traps the signal and writes a
 * marker file, which each test waits on, never a clock.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const EXIT_UNKNOWN_SEAT = 3;
/*
 * How long one turn of the hold lasts, and so the longest a correctly delivered signal can take to be seen. The hold
 * stays in the foreground, with no `wait` and no background job: macOS `/bin/sh` is bash 3.2, which can lose or defer
 * a signal that reaches it as it begins to wait, so a shell parked in `wait` may see the trap late by a whole sleep
 * or never see it at all (`packages/host/src/process-exit.integration.test.ts` says the same of its own program). A
 * foreground sleep is not itself sent a signal aimed at the leader alone, so the sleep must stay short rather than
 * the hold clever: the shell returns from it and runs the pending trap within this long. Measured on bash 3.2.57,
 * one TERM a few ms into the hold: `sleep 1 & wait $!` lost the trap outright 8 times in 20,000 runs and was over
 * 0.3 s late 104 times, no better when the whole group was signalled; this foreground form lost none in 13,000 and
 * was never later than 0.25 s. Shorten it if you like; lengthening it only delays a signal, and bringing `wait`
 * back loses one for good however short the hold, which no timeout above can rescue.
 */
const HOLD_SECONDS = 0.05;

/**
 * A shell that writes `armed` once its trap is set, then writes `caught` when the signal comes. Each marker is written
 * under a temporary name in the same folder and then moved to its own, so it appears whole: a test that finds the file
 * finds its text.
 */
function trapScript(trap: { readonly signal: string; readonly after: string; readonly dir: string }): string {
  const { signal, after, dir } = trap;
  return [
    `mark() { echo "$2" > ${dir}/.$1.part && mv ${dir}/.$1.part ${dir}/$1; }`,
    `trap 'mark caught ${signal}; ${after}' ${signal}`,
    "mark armed ready",
    `while :; do sleep ${HOLD_SECONDS}; done`,
  ].join("\n");
}

function realDaemon(): Promise<BootedDaemon> {
  return cleanups.startDaemon({ launcher: createBunTerminalAdapter, clockStartMs: Date.now() });
}

async function markerOf(daemon: BootedDaemon, name: string): Promise<string | undefined> {
  const marker = Bun.file(`${daemon.home.dir}/${name}`);
  if (await marker.exists()) {
    return (await marker.text()).trim();
  }
  return undefined;
}

async function armedSeat(
  daemon: BootedDaemon,
  trap: { readonly signal: string; readonly after: string },
): Promise<void> {
  unwrap(
    await daemon.host.spawn({
      seat: "sigseat",
      provider: "/bin/sh",
      extraArgs: ["-c", trapScript({ ...trap, dir: daemon.home.dir })],
    }),
  );
  await awaitValue(daemon, () => markerOf(daemon, "armed"), { what: "the seat's trap set" });
}

describe("signalLeader over the socket", () => {
  test("delivers the named signal to the seat's program, which then ends as it chose", async () => {
    const daemon = await realDaemon();
    await armedSeat(daemon, { signal: "TERM", after: "exit 0" });

    const answer = unwrap(await daemon.host.signalLeader("sigseat", "SIGTERM"));

    expect(answer).toEqual({ seat: "sigseat", signal: "SIGTERM", delivery: "sent" });
    expect(
      await awaitValue(daemon, () => markerOf(daemon, "caught"), { what: "the TERM handler's marker" }),
    ).toBe("TERM");
    await awaitSeatGone(daemon, "sigseat", { what: "the seat ended by its own TERM handler" });
  });

  test("answers that a seat that ended, or never was, is unknown, and signals nothing", async () => {
    const daemon = await realDaemon();
    await armedSeat(daemon, { signal: "TERM", after: "exit 0" });
    unwrap(await daemon.host.signalLeader("sigseat", "SIGTERM"));
    await awaitSeatGone(daemon, "sigseat", { what: "the seat ended by its own TERM handler" });

    expect(refusalOf(await daemon.host.signalLeader("sigseat", "SIGTERM")).error).toBe("UNKNOWN_SEAT");
    expect(refusalOf(await daemon.host.signalLeader("never-started", "SIGTERM")).error).toBe("UNKNOWN_SEAT");
  });
});

describe("seatd signal", () => {
  test("sends a signal named with or without SIG, and a program that handles it keeps running", async () => {
    const daemon = await realDaemon();
    await armedSeat(daemon, { signal: "USR1", after: ":" });

    const sent = await seatdAt(daemon.home.rootDir, ["signal", "sigseat", "usr1"]);
    expect(sent.exitCode).toBe(0);
    expect(sent.stdout).toContain("sent SIGUSR1 to sigseat's leader");
    expect(
      await awaitValue(daemon, () => markerOf(daemon, "caught"), { what: "the USR1 handler's marker" }),
    ).toBe("USR1");

    const json = jsonOf(await seatdAt(daemon.home.rootDir, ["--json", "signal", "sigseat", "SIGUSR1"]));
    expect(json).toMatchObject({
      ok: true,
      command: "signal",
      result: { seat: "sigseat", signal: "SIGUSR1", delivery: "sent" },
    });
    expect(unwrap(await daemon.host.alive("sigseat")).isAlive).toBe(true);
  });

  test("refuses a number, a name not offered and a seat that is gone, and sends nothing", async () => {
    const daemon = await realDaemon();
    await armedSeat(daemon, { signal: "TERM", after: "exit 0" });

    for (const unsendable of ["15", "STOP", "QUIT", "CONT", "bogus"]) {
      const refused = await seatdAt(daemon.home.rootDir, ["signal", "sigseat", unsendable]);
      expect(refused.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(refused.stderr).toContain("TERM, INT, HUP, USR1, USR2, KILL");
    }
    expect(await markerOf(daemon, "caught")).toBeUndefined();

    const missing = await seatdAt(daemon.home.rootDir, ["signal", "never-started", "TERM"]);
    expect(missing.exitCode).toBe(EXIT_UNKNOWN_SEAT);
  });
});
