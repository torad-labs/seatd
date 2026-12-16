import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
  updateEnvelope,
} from "./_acp-fake.ts";
import { reply } from "./_acp-start-approval.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Which card a permission question is about. `agy` names a call by its own id and may give the same id to another
 * call later; Desktop is drawn each call under an id of its own. A question that named `agy`'s id would then point
 * the person at the earlier call's card, answered long ago, while the call they are asked about sits under another.
 * So Desktop is asked by the id of the card it was just shown, and `agy` is answered by its own request's id.
 */

const MODEL = "--model=claude-antigravity--gem-4-neon";
const CALL = "call-x";
const PERMISSION_RPC_ID = 71;

interface Answer {
  readonly id: JsonValue;
  readonly result: JsonRecord;
}

interface World {
  readonly answers: readonly Answer[];
  readonly emitted: readonly JsonRecord[];
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}

function toolCall(id: string, command: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId: id,
    kind: "execute",
    title: command,
    status: "pending",
    rawInput: { command },
  });
}

function toolCallDone(id: string, text: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text } }],
  });
}

function permissionRequest(toolCallId: string, command: string): JsonRecord {
  return {
    jsonrpc: "2.0",
    id: PERMISSION_RPC_ID,
    method: "session/request_permission",
    params: {
      sessionId: ROSTER_SESSION_ID,
      toolCall: { toolCallId, kind: "execute", title: command, rawInput: { command } },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    },
  };
}

/** The tool calls Desktop was drawn, by the id each card has, in order. */
function cardsOf(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted.flatMap((frame) => {
    const block = recordField(recordField(frame, "event"), "content_block");
    if (block?.type !== "tool_use") {
      return [];
    }
    return stringField(block, "id") ?? [];
  });
}

function asksOf(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted.filter((line) => recordField(line, "request")?.subtype === "can_use_tool");
}

/** A session in one turn, in which `agy` says `said` in order and then waits for its permission to be answered. */
function turnWhere(said: readonly JsonRecord[]): World {
  const answers: Answer[] = [];
  const fake = createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      for (const message of said) {
        self.emit(message);
      }
      await waitUntil(() => answers.length > 0, "the permission answered");
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const agy: FakeAgy = {
    ...fake,
    connection: {
      ...fake.connection,
      respond: (id: JsonValue, result: JsonRecord): boolean => {
        answers.push({ id, result });
        return true;
      },
    },
  };
  const harness = createSessionHarness({ argv: [MODEL, "--permission-mode=default"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  return { answers, emitted: harness.emitted, stdin, running };
}

/** Starts the turn and waits for Desktop to be asked; the question it was asked. */
async function asked(world: World): Promise<JsonRecord> {
  await waitUntil(() => findControlReply(world.emitted, "init-1") !== undefined, "the session open");
  world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  await waitUntil(() => asksOf(world.emitted).length > 0, "Desktop asked");
  const [ask] = asksOf(world.emitted);
  if (ask === undefined) {
    throw new Error("Desktop was not asked");
  }
  return ask;
}

async function finish(world: World): Promise<void> {
  world.stdin.end();
  await world.running;
}

function selected(optionId: string): JsonRecord {
  return { outcome: { outcome: "selected", optionId } };
}

/** Desktop's approval of the card it knows by `card`. */
function approvalOf(card: string | undefined): JsonRecord {
  return wireObject([
    ["behavior", "allow"],
    ["toolUseID", card],
  ]);
}

test("a call id's first use asks permission by that id, the id its card was drawn with", async () => {
  const world = turnWhere([toolCall(CALL, "ls"), permissionRequest(CALL, "ls")]);
  try {
    const ask = await asked(world);
    expect(cardsOf(world.emitted)).toEqual([CALL]);
    expect(stringField(recordField(ask, "request"), "tool_use_id")).toBe(CALL);
    world.stdin.push(reply(ask, approvalOf(CALL)));
    await waitUntil(() => world.answers.length > 0, "agy answered");
    expect(world.answers).toEqual([{ id: PERMISSION_RPC_ID, result: selected("allow") }]);
  } finally {
    await finish(world);
  }
});

/*
 * `call-x` runs and completes; then `agy` uses `call-x` again for a call that needs permission. Its question comes
 * after it announced the second call, or before: either way the second call's card is the one asked about.
 */
test.each([
  {
    label: "announced before it asks",
    second: [toolCall(CALL, "rm -rf build"), permissionRequest(CALL, "rm -rf build")],
  },
  { label: "first heard of in its question", second: [permissionRequest(CALL, "rm -rf build")] },
])(
  "a call id used again, $label, asks permission by its own card's id and never the earlier card's",
  async ({ second }) => {
    const world = turnWhere([toolCall(CALL, "ls"), toolCallDone(CALL, "build"), ...second]);
    try {
      const ask = await asked(world);
      const [oldCard, newCard, ...others] = cardsOf(world.emitted);
      expect(others).toEqual([]);
      expect(oldCard).toBe(CALL);
      expect(newCard).toBeDefined();
      expect(newCard).not.toBe(oldCard);
      expect(stringField(recordField(ask, "request"), "tool_use_id")).toBe(newCard);
      // Desktop answers for the card it was asked about, and `agy` is answered by the id of its own request.
      world.stdin.push(reply(ask, approvalOf(newCard)));
      await waitUntil(() => world.answers.length > 0, "agy answered");
      expect(world.answers).toEqual([{ id: PERMISSION_RPC_ID, result: selected("allow") }]);
    } finally {
      await finish(world);
    }
  },
);

test("an approval that names the earlier call's card approves nothing of the call that asked", async () => {
  const world = turnWhere([
    toolCall(CALL, "ls"),
    toolCallDone(CALL, "build"),
    permissionRequest(CALL, "rm -rf build"),
  ]);
  try {
    const ask = await asked(world);
    world.stdin.push(reply(ask, approvalOf(CALL)));
    await waitUntil(() => world.answers.length > 0, "agy answered");
    expect(world.answers).toEqual([{ id: PERMISSION_RPC_ID, result: selected("reject") }]);
  } finally {
    await finish(world);
  }
});
