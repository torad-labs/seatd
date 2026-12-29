import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import { holdOf } from "./_codex-send-now-phases.ts";
import {
  DEFAULT_EDGES,
  finishEveryTurn,
  gate,
  interruptedTurns,
  openWorld,
  resultsOf,
  sendNowLine,
  turnIdOf,
  turnInputs,
  userLine,
} from "./_codex-send-now-world.ts";
import type { CodexPhase } from "./codex-stop.policy.ts";

/*
 * The person's Stop on a Codex session, in every phase it can arrive in, as the person sees it. A message whose turn
 * runs ends stopped (cancelled), never as an error and never left running. A message still being prepared (Codex
 * starting, or restarted with the message waiting, or the moment before its turn) is answered cancelled at once, while
 * what holds it is still held, and Codex is never given it as a turn: the next message's turn carries the stopped one,
 * marked stopped. With nothing running, Stop changes nothing and waiting messages still run. Send now
 * pressed for a waiting message and then withdrawn no longer stops the message being given to Codex, as long as the
 * stop was not yet sent. Codex's app-server is the fake at the edge; each phase is held open at an edge as in
 * `codex-send-now.service.test.ts`.
 */

const INACTIVE: readonly CodexPhase[] = ["not-initialized", "after-turn", "idle-with-queue", "idle-empty"];

/** Phases with the person's message `u-1` being prepared for Codex. */
const PREPARING: readonly CodexPhase[] = ["codex-starting", "before-turn"];

/** Phases a Stop ends `u-1` in before its turn: in hand, or the next one waiting while Codex is restarted. */
const BEFORE_TURN: readonly CodexPhase[] = [...PREPARING, "codex-restarting"];

const STOPPED_MARK = "[Request interrupted by user]";

/** A message waiting behind; none in an idle session with nothing waiting, where it would be given to Codex at once. */
function waitingIn(phase: CodexPhase): readonly string[] {
  if (phase === "idle-empty") {
    return [];
  }
  return ["u-2"];
}

test("Stop interrupts only the running message, never an idle phase or a waiting message", async () => {
  for (const phase of [...INACTIVE, "user-turn-running"] as const) {
    let stopped: string | undefined;
    const interrupted: string[] = [];
    if (phase === "user-turn-running") {
      stopped = "u-1";
      interrupted.push("turn-1");
    }
    const hold = holdOf(phase);
    const waiting = waitingIn(phase);
    const expected = [...hold.before, ...waiting];
    const world = openWorld(hold.edges);
    await hold.reach(world);
    for (const uuid of waiting) {
      world.stdin.push(userLine(uuid));
    }
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    await waitUntil(() => findControlReply(world.emitted, "stop") !== undefined, "Stop answered");
    const stoppedEarly = interruptedTurns(world);

    hold.release(world);
    await finishEveryTurn(world, expected, stopped);
    world.stdin.end();
    await world.running;

    expect(recordField(findControlReply(world.emitted, "stop"), "response")?.subtype, phase).toBe("success");
    expect(world.given, phase).toEqual(expected);
    expect(
      stoppedEarly.filter((id) => stopped === undefined || id !== turnIdOf(expected, stopped)),
      phase,
    ).toEqual([]);
    expect(interruptedTurns(world), phase).toEqual(interrupted);
    const reasons = expected
      .filter((given) => given.startsWith("u-"))
      .map((given) => {
        if (given === stopped) {
          return ["cancelled", true];
        }
        return ["end_turn", false];
      });
    expect(
      resultsOf(world).map((frame) => [frame.stop_reason, frame.is_error]),
      phase,
    ).toEqual(reasons);
  }
});

test("Stop cancels the preparing message immediately and only the next turn carries it", async () => {
  for (const phase of BEFORE_TURN) {
    const hold = holdOf(phase);
    const world = openWorld(hold.edges);
    await hold.reach(world);
    if (phase === "codex-restarting") {
      world.stdin.push(userLine("u-1"));
    }
    world.stdin.push(userLine("u-2"));
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    await waitUntil(() => resultsOf(world).length === 1, "the stopped message answered");
    const answeredWhileHeld = resultsOf(world).map((frame) => [
      frame.user_message_uuid,
      frame.stop_reason,
      frame.is_error,
    ]);
    const givenWhileHeld = [...world.given];
    const endedWhileHeld = [...world.ended];

    hold.release(world);
    const expected = [...hold.before.filter((given) => given !== "u-1"), "u-2"];
    await finishEveryTurn(world, expected, undefined, 1);
    world.stdin.end();
    await world.running;

    expect(recordField(findControlReply(world.emitted, "stop"), "response")?.subtype, phase).toBe("success");
    expect(answeredWhileHeld, phase).toEqual([["u-1", "cancelled", true]]);
    expect(givenWhileHeld, phase).toEqual(hold.before.filter((given) => given !== "u-1"));
    expect(endedWhileHeld, phase).toEqual([]);
    expect(world.given, phase).toEqual(expected);
    expect(interruptedTurns(world), phase).toEqual([]);
    expect(
      resultsOf(world).map((frame) => frame.stop_reason),
      phase,
    ).toEqual(["cancelled", "end_turn"]);
    const context: JsonRecord[] = [];
    if (phase === "before-turn") {
      context.push({ type: "text", text: expect.stringContaining("Prior prompt") });
    }
    expect(turnInputs(world).at(-1), phase).toEqual([
      ...context,
      { type: "text", text: "message u-1" },
      { type: "text", text: STOPPED_MARK },
      { type: "text", text: "message u-2" },
    ]);
  }
});

test("withdrawing Send now during preparation revokes the interruption before dispatch", async () => {
  for (const phase of PREPARING) {
    const hold = holdOf(phase);
    const world = openWorld(hold.edges);
    await hold.reach(world);
    world.stdin.push(userLine("u-2"));
    world.stdin.push(sendNowLine("send-now", "u-2"));
    world.stdin.push(withdrawLine("u-2"));
    await waitUntil(
      () => findControlReply(world.emitted, "withdraw") !== undefined,
      "the withdrawal answered",
    );

    hold.release(world);
    await finishEveryTurn(world, hold.before, undefined);
    world.stdin.end();
    await world.running;

    expect(
      recordField(recordField(findControlReply(world.emitted, "send-now"), "response"), "response"),
      phase,
    ).toEqual({
      outcome: "applied",
    });
    expect(
      recordField(recordField(findControlReply(world.emitted, "withdraw"), "response"), "response"),
      phase,
    ).toEqual(
      wireObject([
        ["cancelled", true],
        ["message_uuid", "u-2"],
      ]),
    );
    expect(world.given, phase).toEqual([...hold.before]);
    expect(interruptedTurns(world), phase).toEqual([]);
    expect(
      resultsOf(world).map((frame) => frame.stop_reason),
      phase,
    ).toEqual(["end_turn"]);
  }
});

function withdrawLine(uuid: string): JsonRecord {
  return controlLine(
    "withdraw",
    wireObject([
      ["subtype", "cancel_async_message"],
      ["message_uuid", uuid],
    ]),
  );
}

test("withdrawing before turn/start is answered prevents a stop, regardless of when Send now arrived", async () => {
  for (const when of ["during preparation", "after turn/start"]) {
    const answer = gate();
    const preparing = holdOf("before-turn");
    const world = openWorld({
      ...preparing.edges,
      // Codex holds its answer to u-1's turn/start.
      answerTurnStart: (turn: number): Promise<void> => {
        if (turn === 1) {
          return answer.wait();
        }
        return DEFAULT_EDGES.answerTurnStart(turn);
      },
    });
    const release = (): void => preparing.release(world);
    const turnStartSent = (): Promise<void> =>
      waitUntil(answer.isReached, "u-1's turn/start sent, unanswered");
    await preparing.reach(world);
    world.stdin.push(userLine("u-2"));
    if (when === "after turn/start") {
      release();
      await turnStartSent();
    }
    world.stdin.push(sendNowLine("send-now", "u-2"));
    await waitUntil(() => findControlReply(world.emitted, "send-now") !== undefined, "Send now answered");
    release();
    await turnStartSent();
    world.stdin.push(withdrawLine("u-2"));
    await waitUntil(
      () => findControlReply(world.emitted, "withdraw") !== undefined,
      "the withdrawal answered",
    );

    answer.open();
    await finishEveryTurn(world, ["u-1"], undefined);
    world.stdin.end();
    await world.running;

    expect(
      recordField(recordField(findControlReply(world.emitted, "send-now"), "response"), "response"),
      when,
    ).toEqual({ outcome: "applied" });
    expect(world.given, when).toEqual(["u-1"]);
    expect(interruptedTurns(world), when).toEqual([]);
    expect(
      resultsOf(world).map((frame) => frame.stop_reason),
      when,
    ).toEqual(["end_turn"]);
  }
});
