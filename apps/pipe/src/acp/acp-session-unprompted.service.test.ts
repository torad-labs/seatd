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
} from "./_acp-fake.ts";
import { reply } from "./_acp-start-approval.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What the bridge answers for `agy` without asking Desktop: everything in bypass, nothing in dontAsk, and neither
 * once Desktop has set another mode. `agy` is never started approving on its own, so the mode Desktop sets last is
 * the one that holds.
 */

const MODEL = "--model=claude-antigravity--gem-4-neon";

interface Answer {
  readonly id: JsonValue;
  readonly result: JsonRecord;
}

interface World {
  readonly agy: FakeAgy;
  readonly answers: Answer[];
  readonly emitted: JsonRecord[];
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}

function permissionRequest(id: number, toolCallId: string, sessionId = ROSTER_SESSION_ID): JsonRecord {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId, kind: "execute", title: toolCallId, rawInput: {} },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    },
  };
}

function asksDesktop(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .map((line) => recordField(line, "request"))
    .filter((request) => stringField(request, "subtype") === "can_use_tool")
    .map((request) => stringField(request, "tool_use_id") ?? "");
}

/** A session whose `agy` asks permission for one command in each turn, its answers recorded. */
function startSession(mode: string, requestOf = permissionRequest): World {
  const answers: Answer[] = [];
  let turn = 0;
  const fake = createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      turn += 1;
      const asked = turn;
      self.emit(requestOf(asked, `run-${asked}`));
      await waitUntil(
        () => answers.some((answer) => answer.id === asked) || asksDesktop(emitted).includes(`run-${asked}`),
      );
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
  const harness = createSessionHarness({ argv: [MODEL, `--permission-mode=${mode}`], agy });
  const { emitted } = harness;
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  return { agy, answers, emitted, stdin, running };
}

function resultsIn(world: World): number {
  return world.emitted.filter((line) => stringField(line, "type") === "result").length;
}

function selected(optionId: string): JsonRecord {
  return { outcome: { outcome: "selected", optionId } };
}

test("switching from dontAsk to bypass changes rejection to approval without prompting Desktop", async () => {
  const world = startSession("dontAsk");
  world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  await waitUntil(() => resultsIn(world) === 1);
  world.stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "bypassPermissions" }));
  world.stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "And again" } });
  world.stdin.end();
  await world.running;

  const modes = world.agy.calls
    .filter((call) => call.method === "session/set_mode")
    .map((call) => call.params.modeId);
  expect(modes.length).toBeGreaterThan(0);
  expect(modes.every((mode) => mode === "default")).toBe(true);
  expect(world.answers).toEqual([
    { id: 1, result: selected("reject") },
    { id: 2, result: selected("allow") },
  ]);
  expect(asksDesktop(world.emitted)).toEqual([]);
});

test("leaving bypass restores prompts; switching from acceptEdits to dontAsk resets agy to default", async () => {
  const world = startSession("bypassPermissions");
  world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  await waitUntil(() => resultsIn(world) === 1);
  world.stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "default" }));
  await waitUntil(() => findControlReply(world.emitted, "mode-1") !== undefined);
  world.stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "And again" } });
  await waitUntil(() => asksDesktop(world.emitted).includes("run-2"));
  world.stdin.push(controlLine("mode-2", { subtype: "set_permission_mode", mode: "acceptEdits" }));
  await waitUntil(() => findControlReply(world.emitted, "mode-2") !== undefined);
  world.stdin.push({ type: "user", uuid: "u-3", message: { role: "user", content: "Run another" } });
  await waitUntil(() => asksDesktop(world.emitted).includes("run-3"));
  world.stdin.push(controlLine("mode-3", { subtype: "set_permission_mode", mode: "dontAsk" }));
  await waitUntil(() => findControlReply(world.emitted, "mode-3") !== undefined);
  world.stdin.push({ type: "user", uuid: "u-4", message: { role: "user", content: "Last attempt" } });
  world.stdin.end();
  await world.running;

  const modes = world.agy.calls
    .filter((call) => call.method === "session/set_mode")
    .map((call) => call.params.modeId);
  expect(modes.slice(-2)).toEqual(["accept-edits", "default"]);
  expect(world.answers[0]).toEqual({ id: 1, result: selected("allow") });
  expect(asksDesktop(world.emitted)).toEqual(["run-2", "run-3"]);
  expect(world.answers.at(-1)).toEqual({ id: 4, result: selected("reject") });
});

test("Desktop can deny an explicit session place even when ordinary tool permissions are bypassed", async () => {
  const world = startSession("bypassPermissions", (id, toolCallId) => {
    const request = permissionRequest(id, toolCallId);
    return {
      ...request,
      params: {
        ...recordField(request, "params"),
        toolCall: {
          toolCallId,
          name: "call_mcp_tool",
          rawInput: wireObject([
            ["ServerName", "ccd_session"],
            ["ToolName", "start_session"],
            ["Arguments", { cwd: "/other" }],
          ]),
        },
      },
    };
  });
  world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Start there" } });
  try {
    await waitUntil(() => world.answers.length > 0 || asksDesktop(world.emitted).length > 0);
    const ask = world.emitted.find((line) => recordField(line, "request")?.subtype === "can_use_tool");
    expect(recordField(ask, "request")).toMatchObject(
      wireObject([
        ["tool_name", "mcp__ccd_session__start_session"],
        ["input", { cwd: "/other" }],
      ]),
    );
    expect(world.answers).toEqual([]);
    world.stdin.push({
      type: "control_response",
      response: wireObject([
        ["subtype", "success"],
        ["request_id", ask?.request_id],
        ["response", { behavior: "deny", message: "The user refused this place" }],
      ]),
    });
    await waitUntil(() => world.answers.length > 0);
    expect(world.answers).toEqual([{ id: 1, result: selected("reject") }]);
  } finally {
    world.stdin.end();
    await world.running;
  }
});

test("a permission request naming another session is cancelled even in bypass mode", async () => {
  const world = startSession("bypassPermissions", (id, call) => permissionRequest(id, call, "other"));
  world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  world.stdin.end();
  await world.running;
  expect(world.answers).toEqual([{ id: 1, result: { outcome: { outcome: "cancelled" } } }]);
  expect(asksDesktop(world.emitted)).toEqual([]);
});

test.each(["changed", "malformed", "unchanged", "wrong ID"])("ordinary approval: %s", async (edit) => {
  const world = startSession("default");
  try {
    world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
    await waitUntil(() => asksDesktop(world.emitted).length > 0);
    const ask = world.emitted.find((line) => recordField(line, "request")?.subtype === "can_use_tool");
    const original = recordField(recordField(ask, "request"), "input");
    let updatedInput: JsonValue = null;
    let expected = "reject";
    if (edit === "changed") {
      updatedInput = { ...original, command: "different" };
    } else if (edit === "unchanged") {
      updatedInput = { ...original };
      expected = "allow";
    }
    let toolUseId = "run-1";
    if (edit === "wrong ID") {
      updatedInput = { ...original };
      toolUseId = "different";
    }
    const decision = wireObject([
      ["behavior", "allow"],
      ["updatedInput", updatedInput],
      ["toolUseID", toolUseId],
    ]);
    world.stdin.push(reply(ask, decision));
    await waitUntil(() => world.answers.length > 0);
    expect(world.answers).toEqual([{ id: 1, result: selected(expected) }]);
  } finally {
    world.stdin.end();
    await world.running;
  }
});

test("a one-time decision cannot select a standing ACP grant", async () => {
  const world = startSession("default", (id, toolCallId) => {
    const request = permissionRequest(id, toolCallId);
    return {
      ...request,
      params: {
        ...recordField(request, "params"),
        options: [{ optionId: "always", kind: "allow_always", name: "Always allow" }],
      },
    };
  });
  try {
    world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
    await waitUntil(() => asksDesktop(world.emitted).length > 0);
    const ask = world.emitted.find((line) => recordField(line, "request")?.subtype === "can_use_tool");
    world.stdin.push(reply(ask, { behavior: "allow" }));
    await waitUntil(() => world.answers.length > 0);
    expect(world.answers).toEqual([{ id: 1, result: { outcome: { outcome: "cancelled" } } }]);
  } finally {
    world.stdin.end();
    await world.running;
  }
});
