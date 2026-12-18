import { describe, expect, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import type { WaitTimer } from "../cli/delivery-wait.service.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import {
  CLOSE_CONNECTION,
  HOLD,
  KILLED,
  QUIESCED,
  type Scene,
  SEAT,
  STALE_TOKEN,
  sceneOf,
  UNKNOWN,
} from "./_stop-daemon.ts";
import { type StopEnd, stopAcrossRestart } from "./stop-across-restart.service.ts";

/*
 * `seatd stop` across a restart of the daemon alone, through the CLI's own connect over a real unix socket and
 * a clock the test moves. Only the daemon is a stand-in (`_stop-daemon.ts`).
 */

/** The stop's own wait, a minute, and the longest pause between its tries. */
const DEADLINE_MS = 60_000;
const MAX_DELAY_MS = 1000;

/**
 * The stop on a scene under a clock that moves only when the stop waits, with how long it waited; the scene ends.
 * A timer still running when the daemon holds a request runs out then, moving the clock by its whole length, as that
 * much time would pass; a stopped one moves nothing. Each connect takes `connectMs` of that clock once it is made.
 */
async function stopOn(
  scene: Scene,
  options: { readonly connectMs?: number } = {},
): Promise<{ readonly end: StopEnd; readonly waitedMs: number }> {
  let nowMs = 0;
  const pass = (milliseconds: number): Promise<void> => {
    nowMs += milliseconds;
    return Promise.resolve();
  };
  const startTimer = (milliseconds: number): WaitTimer => {
    const stopped = Promise.withResolvers<"stopped">();
    const ranOut = scene.held().then((): "ran out" => "ran out");
    return {
      expired: Promise.race([ranOut, stopped.promise]).then(async (how: string): Promise<void> => {
        if (how === "ran out") {
          await pass(milliseconds);
        }
      }),
      stop: (): void => stopped.resolve("stopped"),
    };
  };
  try {
    const end = await stopAcrossRestart({
      seat: SEAT,
      connect: async () => {
        const connected = await connectToDaemon({ env: {}, rootFlag: scene.root });
        await pass(options.connectMs ?? 0);
        return connected;
      },
      send: (client: SeatdClient) => client.stop(SEAT),
      edges: { now: (): number => nowMs, sleep: pass, startTimer },
    });
    return { end, waitedMs: nowMs };
  } finally {
    scene.end();
  }
}

describe("a stop a daemon on its way out does not take", () => {
  test("a stop the quiesced daemon refuses is sent again until a daemon kills the seat", async () => {
    const stops = [QUIESCED, QUIESCED, KILLED];
    const tries = stops.length;
    const scene = await sceneOf({ hasToken: true, answers: { stops } });
    const { end } = await stopOn(scene);
    expect(end).toEqual({ kind: "answered", outcome: { ok: true, value: { isKilled: true } } });
    expect(scene.stopsAsked()).toBe(tries);
  });

  test("a token the next daemon has not issued yet is presented again until it has", async () => {
    const scene = await sceneOf({
      hasToken: true,
      answers: { handshakes: [STALE_TOKEN, STALE_TOKEN], stops: [KILLED] },
    });
    const { end } = await stopOn(scene);
    expect(end).toEqual({ kind: "answered", outcome: { ok: true, value: { isKilled: true } } });
    expect(scene.stopsAsked()).toBe(1);
  });

  test("a socket nobody listens on for a minute ends the stop with exit 4, saying the seat may still run", async () => {
    const { end, waitedMs } = await stopOn(await sceneOf({ hasToken: true }));
    expect(end).toMatchObject({
      kind: "failed",
      failure: {
        exitCode: EXIT_CODE.refused,
        error: "UNREACHABLE",
        reason: expect.stringContaining(
          `no seatd answered the stop of ${SEAT} within 60 s, so it may still run`,
        ),
      },
    });
    expect(waitedMs).toBeLessThanOrEqual(DEADLINE_MS);
    expect(waitedMs).toBeGreaterThan(DEADLINE_MS - MAX_DELAY_MS);
  });
});

/** A stop that ran out of its minute: exit 4, saying the seat may still run. */
const OUT_OF_TIME: Readonly<Record<string, unknown>> = {
  kind: "failed",
  failure: { exitCode: EXIT_CODE.refused, reason: expect.stringContaining(`stop of ${SEAT} within 60 s`) },
};

describe("a stop that keeps its minute end to end", () => {
  test("a daemon that takes the stop and never answers ends it at 60 s, not at the client's five minutes", async () => {
    const scene = await sceneOf({ hasToken: true, answers: { stops: [] } });
    const { end, waitedMs } = await stopOn(scene);
    expect([end, waitedMs <= DEADLINE_MS, scene.stopsAsked()]).toMatchObject([OUT_OF_TIME, true, 1]);
  });

  test("a handshake the daemon never answers runs within the minute, and no stop is sent", async () => {
    const scene = await sceneOf({ hasToken: true, answers: { handshakes: [HOLD], stops: [KILLED] } });
    const { end, waitedMs } = await stopOn(scene);
    expect([end, waitedMs <= DEADLINE_MS, scene.stopsAsked()]).toMatchObject([OUT_OF_TIME, true, 0]);
  });

  test("a handshake that ends past the deadline sends nothing after it", async () => {
    const scene = await sceneOf({ hasToken: true, answers: { stops: [KILLED] } });
    const { end } = await stopOn(scene, { connectMs: DEADLINE_MS + 1 });
    expect([end, scene.stopsAsked()]).toMatchObject([OUT_OF_TIME, 0]);
  });
});

describe("a stop that ends at its first answer", () => {
  test("an unknown seat is the daemon's answer, and the stop is not sent again", async () => {
    const scene = await sceneOf({ hasToken: true, answers: { stops: [UNKNOWN, KILLED] } });
    const { end, waitedMs } = await stopOn(scene);
    expect(end).toMatchObject({ kind: "answered", outcome: { ok: false, error: { error: "UNKNOWN_SEAT" } } });
    expect(scene.stopsAsked()).toBe(1);
    expect(waitedMs).toBe(0);
  });

  test("a root with no token at all fails at once, since no daemon there will write one", async () => {
    const { end, waitedMs } = await stopOn(await sceneOf({ hasToken: false }));
    expect(end).toMatchObject({
      kind: "failed",
      failure: { exitCode: EXIT_CODE.refused, error: "NO_TOKEN" },
    });
    expect(waitedMs).toBe(0);
  });
});

describe("a stop a daemon took and went away before answering", () => {
  test("is stopped when the next daemon does not know the seat, which only a stop that ran explains", async () => {
    const scene = await sceneOf({ hasToken: true, answers: { stops: [CLOSE_CONNECTION, UNKNOWN] } });
    const { end } = await stopOn(scene);
    expect(end).toEqual({ kind: "stoppedUnanswered" });
    expect(scene.stopsAsked()).toBe(2);
  });

  test("is answered by the next daemon with its own result when that daemon knows the seat and kills it", async () => {
    const scene = await sceneOf({ hasToken: true, answers: { stops: [CLOSE_CONNECTION, KILLED] } });
    const { end } = await stopOn(scene);
    expect(end).toEqual({ kind: "answered", outcome: { ok: true, value: { isKilled: true } } });
    expect(scene.stopsAsked()).toBe(2);
  });

  test("whose stop a quiesced daemon refused, which did not run it, keeps the unknown seat as its answer", async () => {
    const scene = await sceneOf({ hasToken: true, answers: { stops: [QUIESCED, UNKNOWN] } });
    const { end } = await stopOn(scene);
    expect(end).toMatchObject({ kind: "answered", outcome: { ok: false, error: { error: "UNKNOWN_SEAT" } } });
    expect(scene.stopsAsked()).toBe(2);
  });
});
