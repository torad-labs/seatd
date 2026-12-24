import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { NO_ACTIVE_TURN } from "./_codex-fake-server.ts";
import {
  callsOf,
  closeWorld,
  completion,
  firstTurnGiven,
  openStartWorld,
  pressStop,
  resultsOf,
  type StartWorld,
  userLine,
} from "./_codex-turn-start-world.ts";

/*
 * A stop owed to a turn Codex has named but not started (codex-interrupt.service.ts), by what comes next, and a stop
 * once the turn has started, by what Codex does with it. Codex takes `turn/interrupt` only once it has said
 * `turn/started`; the world's Codex refuses it before then, as codex-cli 0.170.0 does. Each row says what the person
 * sees: the result Desktop is given for `u-1`, and whether the stop reached Codex.
 */

/** Codex says `turn/started` for `turnId`, and the session has taken it (its lines are handled in one pass). */
async function codexStarts(world: StartWorld, turnId: string): Promise<void> {
  world.codex.startTurn(turnId);
  await Bun.sleep(0);
}

/** Codex's `error` notice for `turnId`, after which it does not retry. */
function errorNotice(turnId: string, message: string): JsonRecord {
  return {
    jsonrpc: "2.0",
    method: "error",
    params: { threadId: "thread-1", turnId, error: { message }, willRetry: false },
  };
}

/** The `turn/interrupt`s Codex refused, as the session logged them. */
function refusalsOf(world: StartWorld): readonly string[] {
  return world.logs.filter((line) => line.includes("turn/interrupt") && line.includes("refused"));
}

const ORDERS = [
  ["stop", "start"],
  ["stop", "answer", "start"],
  ["stop", "start", "answer"],
  ["start", "stop"],
] as const;

test("Stop reaches Codex once, and only once both the answer and turn/started are in", async () => {
  for (const steps of ORDERS) {
    const label = steps.join(" → ");
    const world = openStartWorld({
      isAnswerHeld: steps.some((step) => step === "answer"),
      onInterrupt: "stops",
    });
    await firstTurnGiven(world);
    for (const step of steps) {
      expect(callsOf(world, "turn/interrupt"), label).toEqual([]);
      expect(resultsOf(world), label).toEqual([]);
      if (step === "start") {
        await codexStarts(world, "turn-1");
      } else if (step === "answer") {
        world.answerTurnStart(1);
        await Bun.sleep(0);
      } else {
        await pressStop(world, "stop-1");
      }
    }
    await waitUntil(() => resultsOf(world).length > 0, label);
    await closeWorld(world);
    expect(
      callsOf(world, "turn/interrupt").map(({ turnId }) => turnId),
      label,
    ).toEqual(["turn-1"]);
    expect(refusalsOf(world), label).toEqual([]);
    expect(
      resultsOf(world).map((frame) => [frame.stop_reason, frame.is_error, frame.result]),
      label,
    ).toEqual([["cancelled", true, ""]]);
  }
});

test("a turn lost before turn/started reports its own failure without sending the pending Stop", async () => {
  for (const error of ["usage limit reached", "codex app-server exited"]) {
    const world = openStartWorld({ isAnswerHeld: false, onInterrupt: "stops" });
    await firstTurnGiven(world);
    await pressStop(world, "stop-1");
    if (error === "usage limit reached") {
      world.codex.emit(completion("turn-1", "failed", error));
    } else {
      world.codex.closeIncoming();
    }
    await waitUntil(() => resultsOf(world).length > 0, error);
    await closeWorld(world);
    expect(callsOf(world, "turn/interrupt"), error).toEqual([]);
    expect(refusalsOf(world), error).toEqual([]);
    expect(
      resultsOf(world).map((frame) => [frame.stop_reason, frame.is_error, frame.result]),
      error,
    ).toEqual([["end_turn", true, error]]);
  }
});

const REFUSED = [
  { name: "completed before refusal", end: undefined, error: undefined },
  {
    name: "completed",
    end: (world: StartWorld): void => world.codex.emit(completion("turn-1", "completed")),
    error: undefined,
  },
  {
    name: "failed, with Codex's error",
    end: (world: StartWorld): void => world.codex.emit(completion("turn-1", "failed", "usage limit reached")),
    error: "usage limit reached",
  },
  {
    name: "failed, after Codex's error notice",
    end: (world: StartWorld): void => {
      world.codex.emit(errorNotice("turn-1", "stream disconnected"));
      world.codex.emit(completion("turn-1", "failed"));
    },
    error: "stream disconnected",
  },
  {
    name: "failed, giving no reason",
    end: (world: StartWorld): void => world.codex.emit(completion("turn-1", "failed")),
    error: `codex refused to stop the turn (${NO_ACTIVE_TURN.code}): ${NO_ACTIVE_TURN.message}`,
  },
];

test("a refused Stop cannot override the turn's own completion, failure or error detail", async () => {
  for (const { name, end, error } of REFUSED) {
    let onInterrupt: "ends-first" | "ended" = "ended";
    if (end === undefined) {
      onInterrupt = "ends-first";
    }
    const world = openStartWorld({ isAnswerHeld: false, onInterrupt });
    await firstTurnGiven(world);
    await codexStarts(world, "turn-1");
    await pressStop(world, "stop-1");
    await waitUntil(() => refusalsOf(world).length > 0, `Codex refusal before ${name}`);
    end?.(world);
    await waitUntil(() => resultsOf(world).length > 0, `answer after ${name}`);
    await closeWorld(world);
    expect(
      callsOf(world, "turn/interrupt").map(({ turnId }) => turnId),
      name,
    ).toEqual(["turn-1"]);
    expect(refusalsOf(world), name).toHaveLength(1);
    expect(
      resultsOf(world).map((frame) => [frame.stop_reason, frame.is_error, frame.result]),
      name,
    ).toEqual([["end_turn", error !== undefined, error ?? ""]]);
  }
});

function sendNowLine(requestId: string, uuid: string): JsonRecord {
  return controlLine(
    requestId,
    wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", uuid],
      ["priority", "now"],
    ]),
  );
}

test("Send now while the running turn is named but not started stops it on turn/started, then runs the message", async () => {
  const world = openStartWorld({ isAnswerHeld: false, onInterrupt: "stops" });
  await firstTurnGiven(world);
  world.stdin.push(userLine("u-2"));
  world.stdin.push(sendNowLine("now-1", "u-2"));
  await waitUntil(() => findControlReply(world.emitted, "now-1") !== undefined, "Send now answered");
  const answer = recordField(recordField(findControlReply(world.emitted, "now-1"), "response"), "response");
  expect(stringField(answer, "outcome")).toBe("applied");

  await codexStarts(world, "turn-1");
  await waitUntil(() => callsOf(world, "turn/start").length === 2, "u-2 given to Codex");
  await codexStarts(world, "turn-2");
  world.codex.emit(completion("turn-2", "completed"));
  await waitUntil(() => resultsOf(world).length === 2, "both answered");
  await closeWorld(world);

  expect(callsOf(world, "turn/interrupt").map((params) => params.turnId)).toEqual(["turn-1"]);
  expect(refusalsOf(world)).toEqual([]);
  // u-1's turn ends cancelled, then u-2's runs to its end.
  expect(resultsOf(world).map((result) => result.stop_reason)).toEqual(["cancelled", "end_turn"]);
});
