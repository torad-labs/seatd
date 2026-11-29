import { describe, expect, test } from "bun:test";
import { until, untilRetrying } from "../session/_fake-terminal.ts";
import {
  type StandInDaemon,
  type StandInDaemonOptions,
  startStandInDaemon,
} from "../session/_stand-in-daemon.ts";
import type { ReconnectTiming } from "../session/attach-reconnect.service.ts";
import { TERMINAL_RESTORE } from "../session/terminal-restore.policy.ts";
import { attachRun, type Cleanups, ESC, isolated, SEAT, VIEWPORT } from "./_attach-run-fixtures.ts";

/**
 * `seatd attach` when the daemon goes away under it, against a stand-in daemon on a real unix socket. The
 * attach stays in its terminal, says it is reconnecting, drops what is typed meanwhile, and attaches to the
 * same seat again once a daemon answers on the socket. The pacing is shortened so a test waits milliseconds.
 */

const FAST: ReconnectTiming = { firstDelayMs: 10, maxDelayMs: 40, seatGoneAfterMs: 300 };
/** Long enough for several more tries at the fast pacing. */
const SEVERAL_TRIES_MS = 200;
const RECONNECTING = /reconnecting to seat agent-1/u;
const DETACH_CHORD = "\u0001d";
const UNKNOWN_SEAT = { error: "UNKNOWN_SEAT", reason: `no such seat: ${SEAT}` };
/** A kitty keyboard push, `CSI > flags u`, or pop, `CSI < count u`. */
const KITTY_KEYBOARD = new RegExp(`${ESC}\\[(?<op>[<>])(?<count>\\d*)u`, "gu");
const BUSY = { error: "BACKEND_DENIED", reason: "the holder is busy" };

/** An attach on the seat's own token, which a reconnect can show again, at the fast pacing. */
function attachFast(cleanups: Cleanups): ReturnType<typeof attachRun> {
  return attachRun({ cleanups, attach: VIEWPORT, reconnectTiming: FAST, credential: "SEATD_SEAT_TOKEN" });
}

/** A daemon started again on the socket the first one listened on, as a restart leaves it. */
function restartOn(cleanups: Cleanups, socketPath: string, options?: StandInDaemonOptions): StandInDaemon {
  const daemon = startStandInDaemon(socketPath, options);
  cleanups.push(() => daemon.stop());
  return daemon;
}

function saysReconnecting(notices: readonly string[]): boolean {
  return notices.some((line) => RECONNECTING.test(line));
}

/** How many kitty keyboard modes a terminal fed `stream` is left with: `CSI > n u` pushes, `CSI < n u` pops n. */
function kittyDepth(stream: string): number {
  let depth = 0;
  for (const match of stream.matchAll(KITTY_KEYBOARD)) {
    if (match.groups?.op === ">") {
      depth += 1;
    } else {
      depth = Math.max(0, depth - Number(match.groups?.count || "1"));
    }
  }
  return depth;
}

describe("an attach the daemon goes away under", () => {
  test(
    "comes back to the same seat by itself, with the same request, and takes keys again",
    isolated(async (cleanups) => {
      const { daemon, tty, exit } = await attachFast(cleanups);
      daemon.drop();
      await until(() => daemon.attachRequests.length === 2, "the attach to come back");
      expect(daemon.attachRequests[1]).toEqual(daemon.attachRequests[0]);
      expect(saysReconnecting(tty.notices)).toBe(true);
      // Keys are dropped until the new attach's reply is in, and on a loaded host that comes well after the daemon has
      // the request (whole check, 21:03 CT November 17, 2026), so the key is typed until one reaches the seat.
      await untilRetrying(() => daemon.writes.length > 0, {
        attempt: () => tty.type("back"),
        label: "the keys after the reconnect",
      });
      expect(new Set(daemon.writes.map((write) => write.bytes))).toEqual(new Set(["back"]));
      tty.type(DETACH_CHORD);
      expect(await exit).toBe(0);
    }),
  );
  test(
    "never hands the seat the keys typed while the daemon was down",
    isolated(async (cleanups) => {
      const { daemon, tty, exit } = await attachFast(cleanups);
      daemon.stop();
      await until(() => saysReconnecting(tty.notices), "the reconnecting notice");
      tty.type("typed-while-down\r");
      const back = restartOn(cleanups, daemon.socketPath);
      await until(() => back.attachRequests.length === 1, "the attach to come back");
      await untilRetrying(() => back.writes.length > 0, {
        attempt: () => tty.type("x"),
        label: "the key typed after the reconnect",
      });
      expect(new Set(back.writes.map((write) => write.bytes))).toEqual(new Set(["x"]));
      tty.type(DETACH_CHORD);
      expect(await exit).toBe(0);
    }),
  );
});

describe("an attach made with a minted attach token", () => {
  test(
    "ends with exit 1 as a lost attach when the daemon goes away, since its spent token opens nothing again",
    isolated(async (cleanups) => {
      const { daemon, tty, exit, errLines } = await attachRun({
        cleanups,
        attach: VIEWPORT,
        reconnectTiming: FAST,
        credential: "SEATD_ATTACH_TOKEN",
      });
      daemon.stop();
      expect(await exit).toBe(1);
      expect(saysReconnecting(tty.notices)).toBe(false);
      expect(tty.isRaw).toBe(false);
      expect(errLines).toHaveLength(1);
      expect(errLines[0]?.line).toStartWith("[attach lost: ");
      expect(errLines[0]?.isRawWhenPrinted).toBe(false);
      expect(errLines[0]?.isRestoredWhenPrinted).toBe(true);
    }),
  );
});

describe("the terminal while an attach reconnects", () => {
  test(
    "is out of the kitty keyboard mode a seat pushed in its alternate screen, so keys arrive as a shell's",
    isolated(async (cleanups) => {
      const { daemon, tty, exit } = await attachFast(cleanups);
      daemon.output(`${ESC}[?1049h${ESC}[>1u`);
      await until(() => kittyDepth(tty.written.join("")) === 1, "the seat's kitty keyboard push");
      daemon.stop();
      await until(() => saysReconnecting(tty.notices), "the reconnecting notice");
      expect(kittyDepth(tty.written.join(""))).toBe(0);
      tty.type(DETACH_CHORD);
      expect(await exit).toBe(0);
    }),
  );
});

describe("while an attach reconnects", () => {
  test(
    "it says it is reconnecting, that keys are dropped and how to detach, with the seat's modes put back",
    isolated(async (cleanups) => {
      const { daemon, tty, exit } = await attachFast(cleanups);
      daemon.stop();
      await until(() => saysReconnecting(tty.notices), "the reconnecting notice");
      const notice = tty.notices.find((line) => RECONNECTING.test(line)) ?? "";
      expect(notice).toContain("dropped");
      expect(notice).toContain("Ctrl-A d");
      expect(tty.isRaw).toBe(true);
      expect(tty.written).toContain(TERMINAL_RESTORE);
      tty.type(DETACH_CHORD);
      expect(await exit).toBe(0);
    }),
  );
  test(
    "the detach chord exits 0 and prints the detach line on a terminal that is back",
    isolated(async (cleanups) => {
      const { daemon, tty, exit, errLines } = await attachFast(cleanups);
      daemon.stop();
      await until(() => saysReconnecting(tty.notices), "the reconnecting notice");
      tty.type(DETACH_CHORD);
      expect(await exit).toBe(0);
      expect(errLines).toEqual([
        { line: `[detached (from seat ${SEAT})]`, isRawWhenPrinted: false, isRestoredWhenPrinted: true },
      ]);
    }),
  );
  test(
    "a signal that stops the process detaches",
    isolated(async (cleanups) => {
      const { daemon, tty, exit } = await attachFast(cleanups);
      daemon.stop();
      await until(() => saysReconnecting(tty.notices), "the reconnecting notice");
      tty.signal();
      expect(await exit).toBe(0);
      expect(tty.isRaw).toBe(false);
    }),
  );
});

describe("a daemon that comes back refusing the attach", () => {
  test(
    "is waited out while it does not know the seat yet, and the attach comes back once it does",
    isolated(async (cleanups) => {
      const { daemon, tty, exit } = await attachFast(cleanups);
      daemon.stop();
      let refusals = 2;
      const back = restartOn(cleanups, daemon.socketPath, {
        refuseAttach: () => {
          if (refusals === 0) {
            return;
          }
          refusals -= 1;
          return UNKNOWN_SEAT;
        },
      });
      await until(() => back.attachRequests.length === 1, "the attach to come back");
      tty.type(DETACH_CHORD);
      expect(await exit).toBe(0);
    }),
  );
  test(
    "ends the attach with exit 1 and says the seat is gone when it still does not know it",
    isolated(async (cleanups) => {
      const { daemon, exit, errLines } = await attachFast(cleanups);
      daemon.stop();
      restartOn(cleanups, daemon.socketPath, { refuseAttach: () => UNKNOWN_SEAT });
      expect(await exit).toBe(1);
      expect(errLines).toEqual([
        {
          line: `[seat ${SEAT} no longer exists: the daemon came back without it]`,
          isRawWhenPrinted: false,
          isRestoredWhenPrinted: true,
        },
      ]);
    }),
  );
  test(
    "is said once per reason while the attach keeps trying",
    isolated(async (cleanups) => {
      const { daemon, tty, exit } = await attachFast(cleanups);
      daemon.stop();
      const back = restartOn(cleanups, daemon.socketPath, { refuseAttach: () => BUSY });
      await until(() => tty.notices.some((line) => line.includes(BUSY.reason)), "the refusal's notice");
      await Bun.sleep(SEVERAL_TRIES_MS);
      expect(tty.notices.filter((line) => line.includes(BUSY.reason))).toHaveLength(1);
      expect(back.attachRequests).toEqual([]);
      tty.type(DETACH_CHORD);
      expect(await exit).toBe(0);
    }),
  );
});
