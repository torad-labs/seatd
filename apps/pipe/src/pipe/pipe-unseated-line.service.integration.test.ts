import { describe, expect, test } from "bun:test";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  argvFor,
  inScene,
  PLAN,
  PROGRAM,
  PROGRAM_ARGS,
  PROGRAM_EXIT,
  SCOPE,
  SEAT,
  until,
} from "./_pipe-scene.ts";
import { ADMIT_DEADLINE_MS } from "./pipe-admit.service.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * What a launcher says when its program runs without a seat (32-pipe-seats.md), over a real unix socket to the stand-in
 * daemon, with the program in the host's process table: one plain line on its own error output, naming why, and the
 * program running all the same, on the arguments it was given. Said once per run, however seatd answers later.
 */

const REFUSAL = "SEAT_CAPACITY_EXHAUSTED: 8/8 seats occupied";
const REFUSED: JsonValue = { ok: false, error: "BACKEND_DENIED", reason: REFUSAL };
const STOPPED = `seat ${SEAT} ${REFUSAL_REASON.stoppedWhileWaiting}, so nothing was started`;
const SIGTERM_EXIT = 143;
const WITHOUT_SEAT = "the program runs without a seat";
const DEADLINE_LINE = `seatd-pipe: seatd did not admit the seat within ${ADMIT_DEADLINE_MS} ms; ${WITHOUT_SEAT}`;
/** How long the tests give a launcher to write a line it should not, after the answer that would make it write one. */
const LATE_SETTLE_MS = 100;
/** How many times a launcher looks for a seatd that is gone before the test ends its program. */
const MANY_LOOKS = 20;

describe("a launcher whose seatd refuses the seat", () => {
  test("says so once, with seatd's reason, and the program runs without a seat", async () => {
    await inScene({ pipeSpawn: REFUSED }, async ({ daemon, host, deps, lines }) => {
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => host.started.length === 1, "the program started without a seat");
      const [unseated] = host.started;
      expect(unseated?.argv).toEqual([PROGRAM, ...PROGRAM_ARGS]);
      unseated?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(lines).toEqual([`seatd-pipe: seatd refused the seat ${SEAT}: ${REFUSAL}; ${WITHOUT_SEAT}`]);
      expect(daemon.sent("pipeSpawn")).toHaveLength(1);
      expect(daemon.reports()).toEqual([]);
    });
  });
});

describe("a launcher whose seat is stopped while it waits for the seat before it", () => {
  test("says so, starts nothing, and ends as a program that was stopped", async () => {
    await inScene({ pipeSpawn: "never" }, async ({ daemon, host, deps, lines }) => {
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.sent("pipeSpawn").length === 1, "the admission asked for");
      daemon.offer({ ok: false, error: ERROR_CODE.spawnFailed, reason: STOPPED });
      expect(await running).toBe(SIGTERM_EXIT);
      expect(host.started).toHaveLength(0);
      expect(lines).toEqual([`seatd-pipe: ${STOPPED}`]);
    });
  });
});

describe("a launcher that cannot reach seatd", () => {
  test("says so once, and the program runs without a seat", async () => {
    await inScene({ pipeSpawn: PLAN }, async ({ daemon, host, deps, lines }) => {
      const running = runPipe(argvFor(`${daemon.root}-gone`), deps);
      await until(() => host.started.length === 1, "the program started without a seat");
      const [unseated] = host.started;
      expect(unseated?.argv).toEqual([PROGRAM, ...PROGRAM_ARGS]);
      unseated?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith("seatd-pipe: seatd is not reachable (");
      expect(lines[0]).toEndWith(`); ${WITHOUT_SEAT}`);
    });
  });
});

describe("a launcher whose seatd does not answer within the deadline", () => {
  test("waits for the deadline, reports it once and runs the program without a seat", async () => {
    await inScene({ pipeSpawn: "never" }, async ({ daemon, host, deps, lines }) => {
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.sent("pipeSpawn").length === 1, "the admission asked for");
      expect(host.started).toHaveLength(0);
      host.passDeadline();
      await until(() => host.started.length === 1, "the program started without a seat");
      const [unseated] = host.started;
      expect(unseated?.argv).toEqual([PROGRAM, ...PROGRAM_ARGS]);
      unseated?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(lines).toEqual([DEADLINE_LINE]);
    });
  });

  test("says nothing more when seatd refuses the seat after the deadline", async () => {
    await inScene({ pipeSpawn: "never" }, async ({ daemon, host, deps, lines }) => {
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.sent("pipeSpawn").length === 1, "the admission asked for");
      host.passDeadline();
      await until(() => host.started.length === 1, "the program started without a seat");
      daemon.offer(REFUSED);
      await Bun.sleep(LATE_SETTLE_MS);
      host.started[0]?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(lines).toEqual([DEADLINE_LINE]);
    });
  });

  test("tells seatd, which can be reached, that the seat it admits late is not used, and says nothing more", async () => {
    await inScene({ pipeSpawn: "never" }, async ({ daemon, host, deps, lines }) => {
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.sent("pipeSpawn").length === 1, "the admission asked for");
      host.passDeadline();
      await until(() => host.started.length === 1, "the program started without a seat");
      daemon.offer(PLAN);
      await until(() => daemon.reports().length === 1, "the report that the seat is not used");
      expect(daemon.reports()).toEqual([
        {
          kind: "failed",
          reason: `seatd did not admit the seat within ${ADMIT_DEADLINE_MS} ms, so the program runs without it`,
        },
      ]);
      host.started[0]?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(lines).toEqual([DEADLINE_LINE]);
    });
  });
});

test("a program started without its seat ends when that seat is stopped while seatd still had it waiting", async () => {
  await inScene({ pipeSpawn: "never" }, async ({ daemon, host, deps, lines }) => {
    const running = runPipe(argvFor(daemon.root), deps);
    await until(() => daemon.sent("pipeSpawn").length === 1, "the admission asked for");
    host.passDeadline();
    await until(() => host.started.length === 1, "the program started without a seat");
    daemon.offer({ ok: false, error: ERROR_CODE.spawnFailed, reason: STOPPED });
    const [unseated] = host.started;
    await until(() => unseated?.signals.includes("SIGTERM") === true, "the program was told to end");
    unseated?.end({ code: undefined, signal: "SIGTERM" });
    expect(await running).toBe(SIGTERM_EXIT);
    expect(lines).toEqual([
      DEADLINE_LINE,
      `seatd-pipe: seat ${SEAT} was stopped before seatd admitted it, so the program started without it is ended`,
    ]);
  });
});

describe("a launcher that looks again and again for a seatd that is gone", () => {
  test("says once that seatd went away, and not once per look", async () => {
    await inScene({}, async ({ daemon, host, deps, lines }) => {
      let looks = 0;
      const counting = {
        ...deps,
        connect: (root: string | undefined): ReturnType<typeof deps.connect> => {
          looks += 1;
          return deps.connect(root);
        },
      };
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      const running = runPipe(argvFor(daemon.root), counting);
      await until(() => daemon.reports().length === 1, "the start report");
      daemon.end();
      await until(() => looks > MANY_LOOKS, "many looks for the seatd that is gone");
      host.started[0]?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(lines.filter((line) => line.includes("went away"))).toHaveLength(1);
    });
  });
});
