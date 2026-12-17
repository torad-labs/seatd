import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  type FakeAgy,
  findControlReply,
  type LineStream,
} from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * What a person sees of Desktop's control requests on a Codex session while Codex is working: a request is answered
 * when it arrives, not when the running turn ends, and the person's messages are not held behind it. Send now on a
 * waiting message stops the running turn and gives Codex that message next. Codex's app-server is the fake at the edge:
 * its turns run until it is told to stop them, or until the test ends them.
 */

/** The person's first message, the one sent now, and the one sent after it. */
const THREE_TURNS = 3;

interface CodexWorld {
  readonly codex: FakeAgy;
  readonly emitted: JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
}

/** The session's edges; with no `codex`, Codex cannot be started, as when it is not installed. */
function codexDeps(emitted: JsonRecord[], codex: FakeAgy | undefined): CodexSessionDeps {
  let seq = 0;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", "--session-id=desktop-codex-requests"]),
    now: () => Date.now(),
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: () => Promise.resolve({ connection: codex?.connection, reason: "codex is not installed" }),
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:1/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: (): Promise<void> => Promise.resolve(),
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
  };
}

/** Codex's app-server: each turn runs until `turn/interrupt` stops it or the test ends it. */
function fakeCodexWithOpenTurns(): FakeAgy {
  let turns = 0;
  return createFakeAgy((method, params, self) => {
    if (method === "initialize") {
      return { kind: "result", result: { userAgent: "codex/0.170.0" } };
    }
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      turns += 1;
      return { kind: "result", result: { turn: { id: `turn-${turns}` } } };
    }
    if (method === "turn/interrupt") {
      self.emit({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: stringField(params, "turnId"), status: "interrupted" } },
      });
    }
    return { kind: "result", result: {} };
  });
}

function userLine(uuid: string, content: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content } };
}

function endTurn(world: CodexWorld, turnId: string): void {
  world.codex.emit({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { turn: { id: turnId, status: "completed" } },
  });
}

function turnStarts(world: CodexWorld): readonly string[] {
  return world.codex.calls
    .filter((call) => call.method === "turn/start")
    .map((call) => JSON.stringify(call.params.input));
}

function resultsBefore(world: CodexWorld, line: JsonRecord | undefined): number {
  const at = world.emitted.indexOf(line ?? {});
  return world.emitted.slice(0, at).filter((frame) => frame.type === "result").length;
}

/** A Codex session that has answered `initialize` and is running the person's first message, `u-1`. */
async function startWorkingCodex(): Promise<CodexWorld> {
  const codex = fakeCodexWithOpenTurns();
  const emitted: JsonRecord[] = [];
  const stdin = createLineStream();
  const running = runCodexSession(codexDeps(emitted, codex), stdin.iterable);
  const world: CodexWorld = { codex, emitted, stdin, running };
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(userLine("u-1", "Refactor the parser"));
  await waitUntil(() => turnStarts(world).length === 1, "Codex given the first message");
  return world;
}

test("Send now on a message waiting behind Codex's turn is answered at once, and Codex is given it next", async () => {
  const world = await startWorkingCodex();
  world.stdin.push(userLine("u-2", "Stop and fix the build first"));
  world.stdin.push(
    controlLine(
      "send-now",
      wireObject([
        ["subtype", "update_queued_message"],
        ["message_uuid", "u-2"],
        ["priority", "now"],
      ]),
    ),
  );
  world.stdin.push(userLine("u-3", "Then go back to the parser"));
  await waitUntil(() => findControlReply(world.emitted, "send-now") !== undefined, "Send now answered");
  const reply = findControlReply(world.emitted, "send-now");

  expect(recordField(recordField(reply, "response"), "response")).toEqual({ outcome: "applied" });
  expect(resultsBefore(world, reply)).toBe(0);

  await waitUntil(() => turnStarts(world).length === 2, "Codex given the message sent now");
  expect(world.codex.calls.find((call) => call.method === "turn/interrupt")?.params).toEqual({
    threadId: "thread-1",
    turnId: "turn-1",
  });
  expect(turnStarts(world)[1]).toContain("Stop and fix the build first");
  endTurn(world, "turn-2");
  await waitUntil(() => turnStarts(world).length === THREE_TURNS, "Codex given the next message");
  expect(turnStarts(world)[2]).toContain("Then go back to the parser");
  endTurn(world, "turn-3");
  await waitUntil(() => world.emitted.filter((frame) => frame.type === "result").length === THREE_TURNS);
  world.stdin.end();
  await world.running;
  const results = world.emitted.filter((frame) => frame.type === "result");
  expect(results.map((frame) => frame.stop_reason)).toEqual(["cancelled", "end_turn", "end_turn"]);
});

test("Send now on a message Codex already has, or never had, is answered too_late at once", async () => {
  const world = await startWorkingCodex();
  for (const [requestId, uuid] of [
    ["given", "u-1"],
    ["unknown", "u-none"],
  ] as const) {
    world.stdin.push(
      controlLine(
        requestId,
        wireObject([
          ["subtype", "update_queued_message"],
          ["message_uuid", uuid],
          ["priority", "now"],
        ]),
      ),
    );
  }
  await waitUntil(() => findControlReply(world.emitted, "unknown") !== undefined, "both answered");

  for (const requestId of ["given", "unknown"]) {
    const reply = findControlReply(world.emitted, requestId);
    expect(recordField(recordField(reply, "response"), "response")).toEqual({ outcome: "too_late" });
    expect(resultsBefore(world, reply)).toBe(0);
  }
  expect(world.codex.calls.some((call) => call.method === "turn/interrupt")).toBe(false);
  endTurn(world, "turn-1");
  await waitUntil(() => world.emitted.some((frame) => frame.type === "result"));
  world.stdin.end();
  await world.running;
});

test("a request Codex does not serve, sent mid-turn, is refused at once and holds nothing behind it", async () => {
  const world = await startWorkingCodex();
  world.stdin.push(controlLine("title", { subtype: "generate_session_title", description: "parser" }));
  world.stdin.push(controlLine("meter", { subtype: "get_context_usage" }));
  world.stdin.push(controlLine("model", { subtype: "set_model", model: "claude-oai--6.2-astra" }));
  world.stdin.push(controlLine("future", { subtype: "future_desktop_control" }));
  world.stdin.push(userLine("u-2", "Next, the lexer"));
  await waitUntil(
    () =>
      ["title", "meter", "model", "future"].every((id) => findControlReply(world.emitted, id) !== undefined),
    "every request answered while Codex works",
  );

  for (const requestId of ["title", "meter", "model", "future"]) {
    expect(resultsBefore(world, findControlReply(world.emitted, requestId))).toBe(0);
  }
  const refusal = recordField(findControlReply(world.emitted, "title"), "response");
  expect(refusal?.error_code).toBe("unsupported_request");
  expect(stringField(refusal, "error")).toContain("generate_session_title is not offered on codex");
  const broken = recordField(findControlReply(world.emitted, "future"), "response");
  expect(broken?.subtype).toBe("error");
  expect(broken?.error_code).toBeUndefined();
  expect(stringField(broken, "error")).toContain("names no request Claude Desktop sends");

  endTurn(world, "turn-1");
  await waitUntil(() => turnStarts(world).length === 2, "Codex given the next message");
  expect(turnStarts(world)[1]).toContain("Next, the lexer");
  expect(world.codex.calls.filter((call) => call.method === "turn/start")[1]?.params.model).toBe(
    "gpt-6.2-astra",
  );
  endTurn(world, "turn-2");
  await waitUntil(() => world.emitted.filter((frame) => frame.type === "result").length === 2);
  world.stdin.end();
  await world.running;
});

test("requests waiting for initialize hold the next message until each is answered, even when Codex cannot start", async () => {
  const emitted: JsonRecord[] = [];
  const stdin = createLineStream();
  const running = runCodexSession(codexDeps(emitted, undefined), stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("model-1", { subtype: "set_model", model: "claude-oai--6.2-astra" }));
  stdin.push(controlLine("model-2", { subtype: "set_model", model: "claude-oai--6.2-sol" }));
  stdin.push(userLine("u-1", "Start"));
  await waitUntil(() => emitted.some((frame) => frame.type === "result"), "the message answered");
  stdin.end();
  await running;

  const order = emitted.map((frame) => {
    if (frame.type === "result") {
      return "result";
    }
    return stringField(recordField(frame, "response"), "request_id");
  });
  expect(order).toEqual(["init-1", "model-1", "model-2", "result"]);
  const answer = emitted.at(-1);
  expect(stringField(answer, "subtype")).toBe("error_during_execution");
  expect(answer?.is_error).toBe(true);
  expect(stringField(answer, "result")).toContain("codex is not installed");
});
