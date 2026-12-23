import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";
import { recordWireOf } from "./acp-record-wire.service.ts";

/* What a session run for an adapter reads from it and writes to it, in place of Desktop's lines. */

interface Wired {
  readonly written: JsonRecord[];
  readonly logged: string[];
  readonly wire: ReturnType<typeof recordWireOf>;
  /** The session's own lines for what the adapter wrote. */
  asks(...lines: readonly unknown[]): Promise<readonly unknown[]>;
}

async function* each(lines: readonly unknown[]): AsyncIterable<string> {
  for (const line of lines) {
    if (typeof line === "string") {
      yield await Promise.resolve(line);
    } else {
      yield JSON.stringify(line);
    }
  }
}

function wired(): Wired {
  const written: JsonRecord[] = [];
  const logged: string[] = [];
  const wire = recordWireOf({
    writeLine: (line: JsonRecord): void => {
      written.push(line);
    },
    log: (line: string): void => {
      logged.push(line);
    },
    observeInteraction: undefined,
  });
  return {
    written,
    logged,
    wire,
    asks: async (...lines: readonly unknown[]): Promise<readonly unknown[]> => {
      const read = await Array.fromAsync(wire.read(each(lines)));
      return read.map((line) => JSON.parse(line));
    },
  };
}

function withId(id: string, more: JsonRecord): JsonRecord {
  return { ...Object.fromEntries([["request_id", id]]), ...more };
}

function reply(id: string, response: JsonRecord): JsonRecord {
  return { type: "control_response", response: withId(id, response) };
}

test("each action asks the session as Desktop would", async () => {
  const input = { command: "ls" };
  const card = { prompt: "card-1", call: "c1", input };
  const ofCall = Object.fromEntries([["toolUseID", "c1"]]);
  const { asks, written } = wired();
  expect(
    await asks(
      { action: "u1", name: "input", payload: { text: "hi" } },
      { action: "s1", name: "interrupt", payload: { turn: "1:t1" } },
      { action: "y1", name: "permission", payload: { ...card, decision: "allow" } },
      { action: "n1", name: "permission", payload: { ...card, call: "c1_g2", decision: "deny" } },
      { action: "q1", name: "question", payload: { ...card, answers: { colour: "red" } } },
      { action: "m1", name: "set_mode", payload: { value: "plan" } },
      { action: "k1", name: "stop_task", payload: { task: "acp-task-1" } },
    ),
  ).toMatchObject([
    { type: "user", uuid: "u1", message: { role: "user", content: "hi" } },
    withId("s1", { type: "control_request", request: { subtype: "interrupt" } }),
    reply("card-1", { subtype: "success", response: { ...ofCall, behavior: "allow", updatedInput: input } }),
    // The card is told of its call's id on its own connection.
    reply("card-1", { subtype: "success", response: { ...ofCall, behavior: "deny" } }),
    reply("card-1", { response: { updatedInput: { ...input, answers: { colour: "red" } } } }),
    withId("m1", { type: "control_request", request: { subtype: "set_permission_mode", mode: "plan" } }),
    withId("k1", {
      type: "control_request",
      request: { subtype: "stop_task", ...Object.fromEntries([["task_id", "acp-task-1"]]) },
    }),
  ]);
  expect(written).toEqual([]);
});

test("an action no session serves is answered no, and a line that is none is not read", async () => {
  const { asks, written, logged } = wired();
  const read = await asks(
    { action: "x1", name: "future", payload: {} },
    { action: "y1", name: "permission", payload: { prompt: "card-1", call: "c1", decision: "allow" } },
    { type: "user", message: { role: "user", content: "as Desktop says it" } },
    "not JSON",
    "",
  );
  expect(read).toEqual([]);
  expect(written).toMatchObject([
    { kind: "answer", action: "x1", status: "refused", detail: expect.stringContaining("future") },
    // Without the input its card showed, nobody can say what was allowed.
    { kind: "answer", action: "y1", status: "refused" },
  ]);
  expect(logged).toHaveLength(2);
});

test("the session's answer to an action is told once, and what it draws for Desktop goes nowhere", async () => {
  const { asks, wire, written } = wired();
  await asks(
    { action: "m1", name: "set_model", payload: { value: "gem" } },
    { action: "m2", name: "set_model", payload: { value: "none" } },
  );
  wire.deps.writeLine({ type: "assistant", message: {} });
  wire.deps.writeLine(reply("m2", { subtype: "error", error: "no such model" }));
  wire.deps.writeLine(reply("m1", { subtype: "success" }));
  wire.deps.writeLine(reply("m1", { subtype: "success" }));
  wire.deps.writeLine(reply("not-asked", { subtype: "success" }));
  expect(written).toEqual([
    { kind: "answer", action: "m2", status: "refused", detail: "no such model" },
    { kind: "answer", action: "m1", status: "done" },
  ]);
});

test("a status read can neither change the operation nor introduce a card, and answers once", async () => {
  const { asks, wire, written } = wired();
  const payload = { subtype: "set_permission_mode", mode: "bypassPermissions" };
  expect(await asks({ action: "read", name: "mcp_status", payload })).toEqual([
    withId("read", { type: "control_request", request: { subtype: "mcp_status" } }),
  ]);
  wire.deps.writeLine(withId("read", { type: "control_request", request: { subtype: "can_use_tool" } }));
  wire.deps.writeLine({ type: "system", subtype: "seatd_told", content: "private" });
  const result = { mcpServers: [{ name: "desk", status: "pending" }] };
  wire.deps.writeLine(reply("read", { subtype: "success", response: result }));
  wire.deps.writeLine(reply("read", { subtype: "error", error: "too late" }));
  expect(written).toEqual([{ kind: "answer", action: "read", status: "done", result }]);
});

test("an SDK reply addresses only a pending SDK request, never an approval, closed or answered call", async () => {
  const { asks, wire } = wired();
  const answer = {
    action: "reply",
    name: "reply_mcp",
    payload: { id: "card", result: { id: 1, result: {} } },
  };
  const call = withId("card", { type: "control_request", request: { subtype: "can_use_tool" } });
  wire.deps.writeLine(call);
  expect(await asks(answer)).toEqual([]);
  const fields = Object.fromEntries([["server_name", "desk"]]);
  const request = { subtype: "mcp_message", ...fields, message: { id: 1, method: "tools/list" } };
  wire.deps.writeLine({ ...call, request });
  wire.deps.writeLine(withId("card", { type: "control_cancel_request" }));
  expect(await asks(answer)).toEqual([]);
  wire.deps.writeLine(withId("sdk", { type: "control_request", request }));
  const accepted = { ...answer, payload: { ...answer.payload, id: "sdk", behavior: "allow" } };
  const body = Object.fromEntries([["mcp_response", answer.payload.result]]);
  expect(await asks(accepted, accepted)).toEqual([reply("sdk", { subtype: "success", response: body })]);
});

test("every fact of the trace is written as it is told", () => {
  const { wire, written } = wired();
  const head = { source: "session", seq: 4, generation: 1 };
  const fact: SessionFact = { ...head, kind: "said", status: "text", turn: "turn-1", text: "hi" };
  wire.deps.observeInteraction?.(fact);
  expect(written).toEqual([{ ...fact }]);
});
