import { expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import { type CodexEventsWorld, openCodexWorld, userLine } from "./_codex-events-world.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";

/*
 * Desktop's answer to an approval Codex asked for runs only the call Desktop was shown: an allow of edited input or of
 * another call is declined, since Codex can run only what it asked for, and a card is answered once.
 */

const COMMAND = "rm -rf build";

interface AnswerWorld extends CodexEventsWorld {
  readonly codex: FakeRpc;
  /** The card Desktop was shown for the approval. */
  readonly card: JsonRecord;
}

const TURN_COMPLETED: JsonRecord = {
  jsonrpc: "2.0",
  method: "turn/completed",
  params: { turn: { id: "turn-1", status: "completed" } },
};

/** A Codex mid-turn that asks approval to run `COMMAND`, and the session. */
async function askedWorld(): Promise<AnswerWorld> {
  const codex = createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "thread/read") {
      return { kind: "result", result: { thread: { path: "/rollouts/thread-1" } } };
    }
    return { kind: "result", result: { turn: { id: "turn-1" } } };
  });
  const world = await openCodexWorld([codex]);
  world.stdin.push(userLine("u-1", "Clean up"));
  await waitUntil(() => codex.calls.some((call) => call.method === "turn/start"));
  codex.emit({
    jsonrpc: "2.0",
    id: "approval",
    method: "item/commandExecution/requestApproval",
    params: { itemId: "tool-1", command: COMMAND },
  });
  await waitUntil(() => cardsIn(world.emitted).length === 1);
  const [card] = cardsIn(world.emitted);
  if (card === undefined) {
    throw new Error("Codex's approval reached no card");
  }
  return { ...world, codex, card };
}

function cardsIn(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted.filter((line) => recordField(line, "request")?.subtype === "can_use_tool");
}

function answerLine(card: JsonRecord, response: JsonRecord): JsonRecord {
  return {
    type: "control_response",
    response: wireObject([...Object.entries(response), ["request_id", card.request_id]]),
  };
}

function allowed(body: JsonRecord): JsonRecord {
  return { subtype: "success", response: { behavior: "allow", ...body } };
}

/** Lines Desktop wrote are handled in order: once this probe is answered, every earlier line was. */
async function settled(world: AnswerWorld): Promise<void> {
  world.stdin.push(controlLine("probe", { subtype: "mcp_status" }));
  await waitUntil(() => world.emitted.some((line) => recordField(line, "response")?.request_id === "probe"));
}

async function endSession(world: AnswerWorld): Promise<void> {
  world.codex.emit(TURN_COMPLETED);
  world.stdin.end();
  await world.running;
}

test("only approval of the original call accepts, and a second answer changes nothing", async () => {
  for (const [name, response, decision] of [
    [
      "an allow echoing the card's call is accepted",
      allowed(
        wireObject([
          ["updatedInput", { command: COMMAND }],
          ["toolUseID", "tool-1"],
        ]),
      ),
      "accept",
    ],
    ["an allow naming nothing more is accepted", allowed({}), "accept"],
    [
      "an allow of an edited command is declined",
      allowed({ updatedInput: { command: "rm -rf /" } }),
      "decline",
    ],
    ["an allow of another call is declined", allowed(wireObject([["toolUseID", "tool-2"]])), "decline"],
    ["a deny is declined", { subtype: "success", response: { behavior: "deny", message: "No" } }, "decline"],
    ["a failed card is declined", { subtype: "error", error: "Desktop could not ask" }, "decline"],
    [
      "an answer neither allow nor deny is declined",
      { subtype: "success", response: { behavior: "maybe" } },
      "decline",
    ],
  ] as const) {
    const world = await askedWorld();
    world.stdin.push(answerLine(world.card, response));
    // A second answer to the same card finds it settled.
    world.stdin.push(answerLine(world.card, allowed({})));
    await settled(world);
    await endSession(world);

    expect(world.codex.replies, name).toEqual([{ id: "approval", result: { decision } }]);
  }
});

test("only a resolution can overtake a held compaction, and a late allow answers nothing", async () => {
  const world = await askedWorld();
  try {
    world.codex.emit({ method: "thread/compacted", params: { turnId: "turn-1" } });
    await waitUntil(
      () => world.codex.calls.some((call) => call.method === "thread/read"),
      "the rollout read",
    );
    world.codex.emit({ method: "item/agentMessage/delta", params: { delta: "after boundary" } });
    world.codex.emit({
      id: "queued",
      method: "item/commandExecution/requestApproval",
      params: { itemId: "tool-2", command: COMMAND },
    });
    for (const requestId of ["queued", "approval"]) {
      world.codex.emit({ method: "serverRequest/resolved", params: { requestId } });
    }
    await waitUntil(() => world.emitted.some((line) => Bun.deepEquals(line, cancelOf(world.card))));
    world.stdin.push(answerLine(world.card, allowed({})));
    await settled(world);
    expect(JSON.stringify(world.emitted)).not.toContain("after boundary");
    expect(world.codex.replies).toEqual([]);
  } finally {
    world.releaseRolloutRead("");
    await endSession(world);
  }
  expect(JSON.stringify(world.emitted)).toContain("after boundary");
  expect(cardsIn(world.emitted)).toHaveLength(1);
  expect(world.codex.replies).toEqual([]);
});

function cancelOf(card: JsonRecord): JsonRecord {
  return wireObject([
    ["type", "control_cancel_request"],
    ["request_id", card.request_id],
  ]);
}

test("closing a card cancels it once and fences late approval; a Codex resolution needs no reply", async () => {
  for (const [event, decisions] of [
    ["turn end", ["decline"]],
    ["dontAsk", ["decline"]],
    ["plan", ["decline"]],
    ["resolved", []],
  ] as const) {
    const world = await askedWorld();
    const cancellation = cancelOf(world.card);
    const boundary = (line: JsonRecord): boolean => {
      if (event === "turn end") {
        return line.type === "result";
      }
      if (event === "resolved") {
        return Bun.deepEquals(line, cancellation);
      }
      return recordField(line, "response")?.request_id === "mode-1";
    };
    if (event === "turn end") {
      world.codex.emit(TURN_COMPLETED);
    } else if (event === "resolved") {
      world.codex.emit({
        jsonrpc: "2.0",
        method: "serverRequest/resolved",
        params: { threadId: "thread-1", requestId: "approval" },
      });
    } else {
      world.stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: event }));
    }
    await waitUntil(() => world.emitted.some(boundary), event);
    const cancelled = world.emitted.filter((line) => Bun.deepEquals(line, cancellation));
    expect(cancelled, event).toEqual([cancellation]);
    const at = world.emitted.findIndex((line) => Bun.deepEquals(line, cancellation));
    expect(at, event).toBeGreaterThan(-1);
    expect(at <= world.emitted.findIndex(boundary), event).toBe(true);
    world.stdin.push(answerLine(world.card, allowed({})));
    await settled(world);
    if (event !== "turn end") {
      world.codex.emit(TURN_COMPLETED);
    }
    world.stdin.end();
    await world.running;
    expect(world.codex.replies, event).toEqual(
      decisions.map((decision) => ({ id: "approval", result: { decision } })),
    );
    expect(
      world.emitted.filter((line) => Bun.deepEquals(line, cancellation)),
      event,
    ).toEqual([cancellation]);
  }
});
