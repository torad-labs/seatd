import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import { holdOf, type Phase } from "./_codex-send-now-phases.ts";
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

/*
 * The person's Stop on a Codex session, in every phase it can arrive in, as the person sees it. A message whose turn
 * runs ends stopped (cancelled), never as an error and never left running. A message still being prepared (Codex
 * starting, the moment before its turn) is answered cancelled at once, while what holds
 * it is still held, and Codex is never given it as a turn: the next message's turn carries
 * the stopped one, marked stopped. With nothing running, Stop changes nothing and waiting messages still run. Send now
 * pressed for a waiting message and then withdrawn no longer stops the message being given to Codex, as long as the
 * stop was not yet sent. Codex's app-server is the fake at the edge; each phase is held open at an edge as in
 * `codex-send-now.service.test.ts`.
 */

/** Phases with no message being prepared, and whether Stop ends the person's message `u-1`. */
const STOP_ROWS: readonly (readonly [Phase, "stops u-1" | "stops nothing"])[] = [
  ["not-initialized", "stops nothing"],
  ["user-turn-running", "stops u-1"],
  ["after-turn", "stops nothing"],
  ["idle-with-queue", "stops nothing"],
  ["idle-empty", "stops nothing"],
];

/** Phases with the person's message `u-1` being prepared for Codex. */
const PREPARING: readonly Phase[] = ["codex-starting", "before-turn"];

const STOPPED_MARK = "[Request interrupted by user]";

function stopReasonsOf(expected: readonly string[], stopped: string | undefined): readonly string[] {
  return expected
    .filter((given) => given.startsWith("u-"))
    .map((given) => {
      if (given === stopped) {
        return "cancelled";
      }
      return "end_turn";
    });
}

/** A message waiting behind; none in an idle session with nothing waiting, where it would be given to Codex at once. */
function waitingIn(phase: Phase): readonly string[] {
  if (phase === "idle-empty") {
    return [];
  }
  return ["u-2"];
}

function stoppedOf(stops: "stops u-1" | "stops nothing"): "u-1" | undefined {
  if (stops === "stops u-1") {
    return "u-1";
  }
  return undefined;
}

for (const [phase, stops] of STOP_ROWS) {
  test(`Stop in ${phase} ${stops}, and the message waiting behind still runs`, async () => {
    const hold = holdOf(phase);
    const stopped = stoppedOf(stops);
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

    expect(recordField(findControlReply(world.emitted, "stop"), "response")?.subtype).toBe("success");
    expect(world.given).toEqual(expected);
    expect(stoppedEarly.filter((turnId) => turnId !== turnIdOf(expected, "u-1"))).toEqual([]);
    expect(interruptedTurns(world)).toEqual(
      expected.filter((given) => given === stopped).map((given) => turnIdOf(expected, given)),
    );
    const results = resultsOf(world);
    expect(results.map((frame) => frame.stop_reason)).toEqual([...stopReasonsOf(expected, stopped)]);
    expect(results.map((frame) => frame.is_error)).toEqual(
      results.map((frame) => frame.stop_reason === "cancelled"),
    );
  });
}

for (const phase of PREPARING) {
  test(`Stop in ${phase} answers the message cancelled at once, while it is held, and Codex never runs it`, async () => {
    const hold = holdOf(phase);
    const world = openWorld(hold.edges);
    await hold.reach(world);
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

    expect(recordField(findControlReply(world.emitted, "stop"), "response")?.subtype).toBe("success");
    expect(answeredWhileHeld).toEqual([["u-1", "cancelled", true]]);
    expect(givenWhileHeld).toEqual(hold.before.filter((given) => given !== "u-1"));
    expect(endedWhileHeld).toEqual([]);
    expect(world.given).toEqual(expected);
    expect(interruptedTurns(world)).toEqual([]);
    expect(resultsOf(world).map((frame) => frame.stop_reason)).toEqual(["cancelled", "end_turn"]);
    const context: JsonRecord[] = [];
    if (phase === "before-turn") {
      context.push({ type: "text", text: expect.stringContaining("Prior prompt") });
    }
    expect(turnInputs(world).at(-1)).toEqual([
      ...context,
      { type: "text", text: "message u-1" },
      { type: "text", text: STOPPED_MARK },
      { type: "text", text: "message u-2" },
    ]);
  });
}

for (const phase of PREPARING) {
  test(`Send now in ${phase}, then the message withdrawn: the message being prepared runs to its end`, async () => {
    const hold = holdOf(phase);
    const world = openWorld(hold.edges);
    await hold.reach(world);
    world.stdin.push(userLine("u-2"));
    world.stdin.push(sendNowLine("send-now", "u-2"));
    world.stdin.push(
      controlLine(
        "withdraw",
        wireObject([
          ["subtype", "cancel_async_message"],
          ["message_uuid", "u-2"],
        ]),
      ),
    );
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
    ).toEqual({
      outcome: "applied",
    });
    expect(
      recordField(recordField(findControlReply(world.emitted, "withdraw"), "response"), "response"),
    ).toEqual(
      wireObject([
        ["cancelled", true],
        ["message_uuid", "u-2"],
      ]),
    );
    expect(world.given).toEqual([...hold.before]);
    expect(interruptedTurns(world)).toEqual([]);
    expect(resultsOf(world).map((frame) => frame.stop_reason)).toEqual(["end_turn"]);
  });
}

function withdrawLine(uuid: string): JsonRecord {
  return controlLine(
    "withdraw",
    wireObject([
      ["subtype", "cancel_async_message"],
      ["message_uuid", uuid],
    ]),
  );
}

/** What happens before Send now is pressed: nothing more, or preparation ends and u-1's `turn/start` is sent. */
type Before = (release: () => void, turnStartSent: () => Promise<void>) => Promise<void>;

function duringPreparation(): Promise<void> {
  return Promise.resolve();
}

async function afterTurnStartSent(release: () => void, turnStartSent: () => Promise<void>): Promise<void> {
  release();
  await turnStartSent();
}

/**
 * When Send now is pressed for the waiting `u-2`: while `u-1` is being prepared, or once `u-1`'s `turn/start` is
 * sent and Codex has not answered it. Either way the stop it owes `u-1` cannot be sent before Codex names the turn.
 */
const LATE_WITHDRAWALS: readonly (readonly [string, Before])[] = [
  ["during preparation", duringPreparation],
  ["after u-1's turn/start is sent", afterTurnStartSent],
];

for (const [when, before] of LATE_WITHDRAWALS) {
  test(`Send now ${when}, withdrawn before Codex answers u-1's turn/start: u-1 is not stopped`, async () => {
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
    await before(release, turnStartSent);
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
    ).toEqual({ outcome: "applied" });
    expect(world.given).toEqual(["u-1"]);
    expect(interruptedTurns(world)).toEqual([]);
    expect(resultsOf(world).map((frame) => frame.stop_reason)).toEqual(["end_turn"]);
  });
}
