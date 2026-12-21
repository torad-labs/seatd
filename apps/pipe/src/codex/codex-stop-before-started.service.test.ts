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
  type OnInterrupt,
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

interface Row {
  readonly name: string;
  readonly isAnswerHeld: boolean;
  readonly onInterrupt: OnInterrupt;
  /** What happens once `u-1`'s turn has been given to Codex. */
  steps(world: StartWorld): Promise<void>;
  /** The `turn/interrupt`s sent, and how many Codex refused. */
  readonly interrupts: number;
  readonly refusals: number;
  readonly stopReason: string;
  /** What `u-1`'s result says went wrong, if anything. */
  readonly error: string | undefined;
}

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

const ROWS: readonly Row[] = [
  {
    name: "Stop after turn/start's answer, then turn/started: the stop is sent on turn/started",
    isAnswerHeld: false,
    onInterrupt: "stops",
    steps: async (world: StartWorld): Promise<void> => {
      await pressStop(world, "stop-1");
      await codexStarts(world, "turn-1");
    },
    interrupts: 1,
    refusals: 0,
    stopReason: "cancelled",
    error: undefined,
  },
  {
    name: "Stop before turn/start's answer, answer, then turn/started: the stop is sent on turn/started",
    isAnswerHeld: true,
    onInterrupt: "stops",
    steps: async (world: StartWorld): Promise<void> => {
      await pressStop(world, "stop-1");
      world.answerTurnStart(1);
      await Bun.sleep(0);
      await codexStarts(world, "turn-1");
    },
    interrupts: 1,
    refusals: 0,
    stopReason: "cancelled",
    error: undefined,
  },
  {
    name: "Stop before turn/start's answer, turn/started before the answer: the stop is sent on the answer",
    isAnswerHeld: true,
    onInterrupt: "stops",
    steps: async (world: StartWorld): Promise<void> => {
      await pressStop(world, "stop-1");
      await codexStarts(world, "turn-1");
      world.answerTurnStart(1);
    },
    interrupts: 1,
    refusals: 0,
    stopReason: "cancelled",
    error: undefined,
  },
  {
    name: "Stop, then the turn fails before turn/started: nothing to stop, Codex's reason is the result",
    isAnswerHeld: false,
    onInterrupt: "stops",
    steps: async (world: StartWorld): Promise<void> => {
      await pressStop(world, "stop-1");
      world.codex.emit(completion("turn-1", "failed", "usage limit reached"));
    },
    interrupts: 0,
    refusals: 0,
    stopReason: "end_turn",
    error: "usage limit reached",
  },
  {
    name: "Stop, then Codex dies before turn/started: nothing to stop, the turn failed with Codex",
    isAnswerHeld: false,
    onInterrupt: "stops",
    steps: async (world: StartWorld): Promise<void> => {
      await pressStop(world, "stop-1");
      world.codex.closeIncoming();
    },
    interrupts: 0,
    refusals: 0,
    stopReason: "end_turn",
    error: "codex app-server exited",
  },
  {
    name: "Stop once the turn started: the stop is sent at once",
    isAnswerHeld: false,
    onInterrupt: "stops",
    steps: async (world: StartWorld): Promise<void> => {
      await codexStarts(world, "turn-1");
      await pressStop(world, "stop-1");
    },
    interrupts: 1,
    refusals: 0,
    stopReason: "cancelled",
    error: undefined,
  },
  {
    name: "Stop once the turn started, which Codex ends before the stop reaches it: the turn's own end",
    isAnswerHeld: false,
    onInterrupt: "ends-first",
    steps: async (world: StartWorld): Promise<void> => {
      await codexStarts(world, "turn-1");
      await pressStop(world, "stop-1");
    },
    interrupts: 1,
    refusals: 1,
    stopReason: "end_turn",
    error: undefined,
  },
  ...[
    {
      name: "completed",
      end: (world: StartWorld): void => world.codex.emit(completion("turn-1", "completed")),
      error: undefined,
    },
    {
      name: "failed, with Codex's error",
      end: (world: StartWorld): void =>
        world.codex.emit(completion("turn-1", "failed", "usage limit reached")),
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
  ].map(
    (ending): Row => ({
      name: `Stop as the turn ends, Codex's refusal before its turn/completed ${ending.name}: the turn's own end`,
      isAnswerHeld: false,
      onInterrupt: "ended",
      steps: async (world: StartWorld): Promise<void> => {
        await codexStarts(world, "turn-1");
        await pressStop(world, "stop-1");
        await waitUntil(() => refusalsOf(world).length > 0, "Codex's refusal");
        ending.end(world);
      },
      interrupts: 1,
      refusals: 1,
      stopReason: "end_turn",
      error: ending.error,
    }),
  ),
];

test.each(ROWS)("$name", async (row) => {
  const world = openStartWorld({ isAnswerHeld: row.isAnswerHeld, onInterrupt: row.onInterrupt });
  await firstTurnGiven(world);
  await row.steps(world);
  await waitUntil(() => resultsOf(world).length > 0, "u-1's result");
  await closeWorld(world);

  expect([callsOf(world, "turn/interrupt").length, refusalsOf(world).length]).toEqual([
    row.interrupts,
    row.refusals,
  ]);
  expect(resultsOf(world).map((result) => [result.stop_reason, result.is_error, result.result])).toEqual([
    [row.stopReason, row.stopReason === "cancelled" || row.error !== undefined, row.error ?? ""],
  ]);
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
