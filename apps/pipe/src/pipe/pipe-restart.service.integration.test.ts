import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { argvFor, GROUP, inScene, PLAN, PROGRAM, SCOPE, SEAT, SEAT_TOKEN, until } from "./_pipe-scene.ts";
import { UNKNOWN_TOKEN } from "./_pipe-stand-in.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * A Claude Desktop session's launcher across a restart of seatd (32-pipe-seats.md sections 2 and 4), as at 22:48 on
 * November 23, 2026: the program runs on in its scope, Desktop's input reaches it whatever the daemon is doing, a line
 * seatd handed over before the restart goes in once, at the caller's next line boundary, and the next daemon holds the
 * seat again and sends its own lines. The daemon is a stand-in that goes away and comes back as a new one
 * (`_pipe-stand-in.ts`); the program is the host's process table (`_pipe-host.ts`).
 */

const REGISTERED_AGAIN = `seatd-pipe: seat ${SEAT} registered again with seatd`;
const DESKTOP_FIRST = '{"type":"control_request","request_id":"d-1","request":{"subtype":"initialize"}}\n';
const HIS_TURN = '{"type":"user","message":{"role":"user","content":"before the restart"}}';
/** The asks seatd hears by the end: the one handed the old daemon's line, then two to the next daemon. */
const ASKS_BY_THE_END = 3;
const NEXT_TURN = '{"type":"user","message":{"role":"user","content":"after the restart"}}';

function lineOffered(id: string, line: string): JsonValue {
  return { ok: true, result: { id, line } };
}

describe("a line seatd handed over just before it restarted", () => {
  test("goes in once, at the caller's next newline, and the next daemon's line follows it", async () => {
    const pipeInput = [lineOffered("a-1", HIS_TURN)];
    await inScene({ pipeInput }, async ({ daemon, host, deps, lines }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      // Desktop is mid-line when the line comes, so the line waits for Desktop's newline.
      host.send(DESKTOP_FIRST);
      host.send('{"type":"user","message":"half');
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.sent("pipeInput").length === 1, "the line handed over");
      const [seated] = host.started;
      await until(() => seated?.read?.join("").endsWith("half") === true, "Desktop's half line carried");

      daemon.restart({
        pipeSpawn: PLAN,
        identify: UNKNOWN_TOKEN,
        pipeInput: [lineOffered("b-1", NEXT_TURN)],
      });
      await until(() => lines.includes(REGISTERED_AGAIN), "the seat registered again");
      host.send(' of a line"}\n');
      await until(
        () => daemon.sent("pipeInput").length === ASKS_BY_THE_END,
        "the next daemon told the second line went in",
      );

      expect(seated?.read?.join("")).toBe(
        `${DESKTOP_FIRST}{"type":"user","message":"half of a line"}\n${HIS_TURN}\n${NEXT_TURN}\n`,
      );
      const [first, again] = daemon.sent("pipeSpawn");
      expect(first).toMatchObject({ seat: SEAT, group: GROUP });
      expect(first).not.toHaveProperty("hostSession");
      expect(again).not.toHaveProperty("hostSession");
      expect(again).toMatchObject({
        seat: SEAT,
        group: GROUP,
        provider: PROGRAM,
        adopt: { pid: seated?.pid ?? 0, scope: SCOPE, token: SEAT_TOKEN },
      });
      // The first ask the next daemon hears says the old daemon's line went in; a daemon's ids carry its start, so
      // the next one settles nothing of its own by it. The one after says its own line went in.
      const [, afterRestart, afterNext] = daemon.sent("pipeInput");
      expect(afterRestart).toMatchObject({ seat: SEAT, token: SEAT_TOKEN, written: "a-1" });
      expect(afterNext).toMatchObject({ seat: SEAT, token: SEAT_TOKEN, written: "b-1" });
      expect(host.started).toHaveLength(1);
      expect(seated?.signals).toEqual([]);
      host.close();
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(daemon.reports().at(-1)).toMatchObject({ kind: "exited", code: 0 });
    });
  });
});

describe("a restarted seatd that does not answer the registration", () => {
  test("never holds Desktop's input up, and holds the seat once a daemon answers", async () => {
    await inScene({}, async ({ daemon, host, deps, lines }) => {
      host.onStart((process) => {
        process.moveTo(SCOPE);
      });
      host.send(DESKTOP_FIRST);
      const running = runPipe(argvFor(daemon.root), deps);
      await until(() => daemon.reports().length === 1, "the start report");
      const [seated] = host.started;

      // Busy, as a daemon scanning 44 surviving scopes at its start is: it takes the connection and never answers.
      daemon.restart({ pipeSpawn: "never", identify: UNKNOWN_TOKEN });
      await until(() => daemon.sent("pipeSpawn").length === 2, "the registration again, unanswered");
      host.send(`${HIS_TURN}\n`);
      await until(() => seated?.read?.join("").endsWith(`${HIS_TURN}\n`) === true, "Desktop's turn carried");

      daemon.restart({ pipeSpawn: PLAN, identify: UNKNOWN_TOKEN });
      await until(() => lines.includes(REGISTERED_AGAIN), "the seat registered again");
      host.send(`${NEXT_TURN}\n`);
      await until(
        () => seated?.read?.join("").endsWith(`${NEXT_TURN}\n`) === true,
        "Desktop's next turn carried",
      );

      expect(seated?.read?.join("")).toBe(`${DESKTOP_FIRST}${HIS_TURN}\n${NEXT_TURN}\n`);
      expect(host.started).toHaveLength(1);
      expect(seated?.signals).toEqual([]);
      host.close();
      seated?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(daemon.reports().at(-1)).toMatchObject({ kind: "exited", code: 0 });
    });
  });
});
