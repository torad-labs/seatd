import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  argvFor,
  CALLER_ENV,
  CALLER_SECRET,
  GROUP,
  inScene,
  PLAN,
  PROGRAM,
  PROGRAM_ARGS,
  PROGRAM_EXIT,
  SCOPE,
  SEAT,
  SEAT_TOKEN,
  until,
} from "./_pipe-scene.ts";
import { UNKNOWN_TOKEN } from "./_pipe-stand-in.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * `seatd-pipe` over a client's connection, on a real unix socket, from its start to its program's exit
 * (32-pipe-seats.md section 2). Two edges are stand-ins: the daemon (`_pipe-stand-in.ts`), which answers as each
 * scenario scripts it and can go away and come back as a new daemon; and the process table (`_pipe-host.ts`), where
 * the program, and the wrapper in front of it when the plan has one, start, reach the seat's containment, and end
 * when the test says. How the launcher meets the containment is in pipe-run-containment.service.integration.test.ts.
 */

const SLOW_MOVES = 4;
const SLOW_MOVE_MS = 10;
/** Claude Desktop's id for the Code session it started the launcher for, which it sets in the launcher's environment. */
const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const HOST_SESSION_VARIABLE = "CLAUDE_CODE_HOST_SESSION_ID";
const STILL_HELD: JsonValue = { ok: true, result: { seat: SEAT } };

describe("a seatd that is slow to admit the seat", () => {
  test("is given a few seconds, after which the program runs without a seat", async () => {
    await inScene({ pipeSpawn: "never" }, async ({ daemon, host, deps }) => {
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.sent("pipeSpawn").length === 1, "the admission asked for");
      expect(host.started).toHaveLength(0);
      host.passDeadline();
      await until(() => host.started.length === 1, "the program started without a seat");
      const [unseated] = host.started;
      expect(unseated?.argv).toEqual([PROGRAM, ...PROGRAM_ARGS]);
      unseated?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
    });
  });
});

describe("a seatd that restarts while the program runs", () => {
  test("is asked to register the running program again, in its scope, under its token and in its group", async () => {
    await inScene({}, async ({ daemon, host, deps, lines }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.reports().length === 1, "the start report");
      daemon.restart({ pipeSpawn: PLAN, identify: UNKNOWN_TOKEN });
      await until(() => daemon.sent("pipeSpawn").length === 2, "the registration again");
      const [first, again] = daemon.sent("pipeSpawn");
      const [seated] = host.started;
      expect(first).toMatchObject({ seat: SEAT, group: GROUP });
      // No Desktop session started this launcher, so it names none.
      expect(first).not.toHaveProperty("hostSession");
      expect(again).not.toHaveProperty("hostSession");
      expect(again).toMatchObject({
        seat: SEAT,
        group: GROUP,
        provider: PROGRAM,
        adopt: { pid: seated?.pid ?? 0, scope: SCOPE, token: SEAT_TOKEN },
      });
      // The launcher says so once the daemon's answer to the registration comes back, a moment after it was sent.
      const said = `seatd-pipe: seat ${SEAT} registered again with seatd`;
      await until(() => lines.includes(said), "the registration answered");
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(daemon.reports().at(-1)).toMatchObject({ kind: "exited", code: 0 });
    });
  });

  test("that still holds the seat is not asked to register it again", async () => {
    await inScene({}, async ({ daemon, host, deps }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.reports().length === 1, "the start report");
      daemon.restart({ pipeSpawn: PLAN, identify: STILL_HELD });
      await until(() => daemon.sent("identify").length === 1, "the identify after the reconnect");
      const [seated] = host.started;
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(daemon.sent("pipeSpawn")).toHaveLength(1);
    });
  });
});

describe("a seatd that still holds the seat and supports pipe-seat-rename", () => {
  test("refreshes the held registration via pipeSpawn adopt without logging a restart", async () => {
    await inScene({}, async ({ daemon, host, deps, lines }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.reports().length === 1, "the start report");
      daemon.restart({ pipeSpawn: PLAN, identify: STILL_HELD, hasPipeSeatRename: true });
      await until(() => daemon.sent("pipeSpawn").length === 2, "the held-seat refresh");
      const [seated] = host.started;
      expect(daemon.sent("pipeSpawn")[1]).toMatchObject({
        seat: SEAT,
        adopt: { pid: seated?.pid ?? 0, scope: SCOPE, token: SEAT_TOKEN },
      });
      expect(lines.some((line) => line.includes("registered again"))).toBe(false);
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(daemon.reports().at(-1)).toMatchObject({ kind: "exited", code: 0 });
    });
  });
});

describe("a restarting seatd that transiently refuses registration", () => {
  test("keeps retrying across quiesced, stopping and startup capacity refusals until registered again", async () => {
    const quiescing: JsonValue = {
      ok: false,
      error: "BACKEND_DENIED",
      reason: "server is quiesced — not accepting new frames",
    };
    const stopping: JsonValue = { ok: false, error: "BACKEND_DENIED", reason: "spawn admission is closed" };
    const busyCapacity: JsonValue = {
      ok: false,
      error: "BACKEND_DENIED",
      reason: "SEAT_CAPACITY_EXHAUSTED: survivor scope count is unknown; retry when the scope scan succeeds",
    };
    await inScene({}, async ({ daemon, host, deps, lines }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.reports().length === 1, "the start report");

      daemon.restart({ pipeSpawn: quiescing, identify: quiescing });
      await until(() => daemon.sent("identify").length > 0, "transient quiescing identify");

      daemon.restart({ pipeSpawn: busyCapacity, identify: UNKNOWN_TOKEN });
      await until(() => daemon.sent("pipeSpawn").length >= 2, "transient capacity refusal");

      daemon.restart({ pipeSpawn: stopping, identify: UNKNOWN_TOKEN });
      const beforeStopping = daemon.sent("pipeSpawn").length;
      await until(() => daemon.sent("pipeSpawn").length > beforeStopping, "transient closed admission");

      daemon.restart({ pipeSpawn: PLAN, identify: UNKNOWN_TOKEN });
      const said = `seatd-pipe: seat ${SEAT} registered again with seatd`;
      await until(() => lines.includes(said), "recovered registration after transient refusals");

      expect(lines.some((line) => line.includes("would not register"))).toBe(false);
      host.started[0]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  });
});

describe("the Desktop session that started the launcher", () => {
  test("is named to seatd on the first spawn and on the registration again after a restart", async () => {
    const env = { ...CALLER_ENV, [HOST_SESSION_VARIABLE]: DESKTOP_SESSION };
    await inScene(
      {},
      async ({ daemon, host, deps }) => {
        host.onStart((process) => {
          process.moveTo(SCOPE);
        });
        const running = runPipe(argvFor(daemon.root), deps);
        await until(() => daemon.reports().length === 1, "the start report");
        daemon.restart({ pipeSpawn: PLAN, identify: UNKNOWN_TOKEN });
        await until(() => daemon.sent("pipeSpawn").length === 2, "the registration again");
        const [first, again] = daemon.sent("pipeSpawn");
        expect(first).toMatchObject({ seat: SEAT, hostSession: DESKTOP_SESSION });
        expect(again).toMatchObject({
          seat: SEAT,
          hostSession: DESKTOP_SESSION,
          adopt: { token: SEAT_TOKEN },
        });
        // The id is all of the caller's environment that reaches seatd.
        expect(JSON.stringify(first)).not.toContain(CALLER_SECRET);
        host.started[0]?.end({ code: 0, signal: undefined });
        expect(await running).toBe(0);
      },
      env,
    );
  });
});

describe("a program run in its seat", () => {
  test("reads its caller's bytes unchanged, and seatd's line whole, at the first line boundary once a line is waiting", async () => {
    const turn = '{"type":"user","message":{"role":"user","content":"his own words"}}';
    const pipeInput: JsonValue[] = [{ ok: true, result: { id: "1", line: turn } }];
    await inScene({ pipeInput }, async ({ daemon, host, deps }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      // The caller is mid-line when seatd's line comes, so the line waits for the caller's newline.
      host.send('{"type":"control_request"');
      host.send('}\n{"type":"user","message":"half');
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.sent("pipeInput").length === 1, "the first ask for a line");
      const [seated] = host.started;
      await until(() => seated?.read?.join("").endsWith("half") === true, "the caller's half line carried");
      host.send(' of a line"}\n');
      await until(() => daemon.sent("pipeInput").length === 2, "the ask that says the line was written");
      expect(seated?.read?.join("")).toBe(
        `{"type":"control_request"}\n{"type":"user","message":"half of a line"}\n${turn}\n`,
      );
      expect(daemon.sent("pipeInput").at(-1)).toMatchObject({ seat: SEAT, token: SEAT_TOKEN, written: "1" });
      host.close();
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  });

  test("puts nothing in before its caller's first line", async () => {
    const pipeInput: JsonValue[] = [{ ok: true, result: { id: "1", line: "seatd's line" } }];
    await inScene({ pipeInput }, async ({ daemon, host, deps }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.sent("pipeInput").length === 1, "the ask for a line");
      await Bun.sleep(SLOW_MOVES * SLOW_MOVE_MS);
      const [seated] = host.started;
      expect(seated?.read).toEqual([]);
      host.send("the caller's initialize\n");
      await until(
        () => seated?.read?.join("") === "the caller's initialize\nseatd's line\n",
        "the line after it",
      );
      host.close();
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  });
});

describe("a program exiting while a pipeInput poll is open", () => {
  test("writes nothing to stderr on normal shutdown", async () => {
    await inScene({ pipeInput: [] }, async ({ daemon, host, deps, lines }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.sent("pipeInput").length === 1, "the open pipeInput poll");
      host.close();
      host.started[0]?.end({ code: PROGRAM_EXIT, signal: undefined });
      expect(await running).toBe(PROGRAM_EXIT);
      expect(lines).toEqual([]);
    });
  });
});
