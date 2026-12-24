import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { EARLIER_CONVERSATION } from "./_codex-send-now-world.ts";
import {
  callsOf,
  closeWorld,
  completion,
  firstTurnGiven,
  inputOf,
  openStartWorld,
  pressStop,
  resultsOf,
  type StartWorld,
  userLine,
} from "./_codex-turn-start-world.ts";
import { STOPPED_MARK } from "./codex-owed.policy.ts";

/*
 * What arrives between `turn/start`'s answer and Codex's `turn/started` (codex-interrupt.service.ts): a model or effort
 * change, alone or followed by Stop, and the same gap with history. Whatever arrives, the turn ends once, a
 * stop reaches Codex once and only after `turn/started` or never, and nothing of it is carried to the next turn: the
 * next message's turn is not stopped and is given only what is its own (and, after a message stopped before its turn,
 * that message once, marked stopped).
 */

const NEW_MODEL = "claude-oai--gpt-5.5";
const NEW_EFFORT = "high";

/** Codex says `turn/started` for `turnId`, and the session has taken it (its lines are handled in one pass). */
async function codexStarts(world: StartWorld, turnId: string): Promise<void> {
  world.codex.startTurn(turnId);
  await Bun.sleep(0);
}

/** Codex is given turn `turn` (from 1), starts it, and completes it. */
async function codexRuns(world: StartWorld, turn: number): Promise<void> {
  await waitUntil(() => callsOf(world, "turn/start").length >= turn, `turn/start ${turn}`);
  await codexStarts(world, `turn-${turn}`);
  world.codex.emit(completion(`turn-${turn}`, "completed"));
}

async function asked(world: StartWorld, requestId: string, request: JsonRecord): Promise<void> {
  world.stdin.push(controlLine(requestId, request));
  await waitUntil(() => findControlReply(world.emitted, requestId) !== undefined, `${requestId} answered`);
}

function interruptedTurns(world: StartWorld): readonly unknown[] {
  return callsOf(world, "turn/interrupt").map((params) => params.turnId);
}

function stopReasonsOf(world: StartWorld): readonly unknown[] {
  return resultsOf(world).map((result) => result.stop_reason);
}

const CHANGES = [
  {
    name: "a model change",
    request: { subtype: "set_model", model: NEW_MODEL },
    /** The turn running when the change came keeps what it was started with; the next one has the change. */
    isOnNextTurnOnly: (first: JsonRecord | undefined, next: JsonRecord | undefined): boolean =>
      first?.model !== "gpt-5.5" && next?.model === "gpt-5.5",
  },
  {
    name: "an effort change",
    request: { subtype: "apply_flag_settings", settings: { effortLevel: NEW_EFFORT } },
    isOnNextTurnOnly: (first: JsonRecord | undefined, next: JsonRecord | undefined): boolean =>
      first?.effort !== NEW_EFFORT && next?.effort === NEW_EFFORT,
  },
] as const;

async function finishTurns(world: StartWorld, isStopped: boolean): Promise<void> {
  if (isStopped) {
    await pressStop(world, "stop-1");
  }
  await codexStarts(world, "turn-1");
  if (!isStopped) {
    world.codex.emit(completion("turn-1", "completed"));
  }
  await waitUntil(() => resultsOf(world).length === 1, "u-1's result");
  world.stdin.push(userLine("u-2"));
  await codexRuns(world, 2);
  await waitUntil(() => resultsOf(world).length === 2, "u-2's result");
  await closeWorld(world);
}

test.each([
  { isStopped: true, interrupted: ["turn-1"], reason: "cancelled" },
  { isStopped: false, interrupted: [], reason: "end_turn" },
])(
  "a change in the start gap affects only the next turn, without replaying history or input (Stop: $isStopped)",
  async ({ isStopped, interrupted, reason }) => {
    for (const change of [...CHANGES, { name: "resumed history", request: undefined }] as const) {
      const resumed = change.request === undefined;
      const world = openStartWorld({
        isAnswerHeld: false,
        onInterrupt: "stops",
        ...(resumed && { earlier: EARLIER_CONVERSATION }),
      });
      await firstTurnGiven(world);
      expect(inputOf(world, 1).includes("Prior prompt"), change.name).toBe(resumed);
      expect(inputOf(world, 1), change.name).toContain("message u-1");
      if (change.request !== undefined) {
        await asked(world, "change-1", change.request);
      }
      await finishTurns(world, isStopped);
      const turns = callsOf(world, "turn/start");
      expect(turns, change.name).toHaveLength(2);
      expect(interruptedTurns(world), change.name).toEqual(interrupted);
      expect(stopReasonsOf(world), change.name).toEqual([reason, "end_turn"]);
      expect(change.request === undefined || change.isOnNextTurnOnly(turns[0], turns[1]), change.name).toBe(
        true,
      );
      const second = inputOf(world, 2);
      expect(second, change.name).toContain("message u-2");
      expect(second, change.name).not.toContain("Prior prompt");
      expect(second, change.name).not.toContain("message u-1");
      expect(second, change.name).not.toContain(STOPPED_MARK);
    }
  },
);
