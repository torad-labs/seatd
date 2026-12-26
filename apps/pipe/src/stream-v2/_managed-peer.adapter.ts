import { Lines } from "../adapters-v2/pipe-lines.policy.ts";

const [adapter, gate] = process.argv.slice(2);
const sessionId = "s";
const threadId = "thread";
const turnId = "turn";
const request = 7;
const CONTEXT = 12;
const WINDOW = 100;
const lines = new Lines();
const decoder = new TextDecoder();

function write(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function update(text: string): void {
  write({
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  });
}
let pending: unknown;
const TURN_MS = 200;
/** Takes a while over each turn, and is gone at the end of its input as `agy` is, whatever it was doing. */
function lingeringTurn(id: unknown): void {
  setTimeout(() => write({ id, result: { stopReason: "end_turn" } }), TURN_MS);
}
if (gate === "turns") {
  process.stdin.on("end", () => process.exit(0));
}
function acp(line: string): void {
  const { method, id, params, result } = JSON.parse(line);
  if (method === "initialize") {
    if (gate === "hold") {
      process.once("SIGUSR1", () => write({ id, result: { protocolVersion: 1 } }));
      write({ method: "test/holding" });
      return;
    }
    write({ id, result: { protocolVersion: 1 } });
  } else if (method === "session/new") {
    write({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    pending = id;
    update(params.prompt[0].text);
    if (gate === "hold") {
      write({
        id: request,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "c" },
          options: [{ kind: "allow_once", optionId: "yes" }],
        },
      });
    } else if (gate === "turns") {
      lingeringTurn(id);
    } else {
      write({ id, result: { stopReason: "end_turn" } });
      process.exitCode = 0;
      process.stdin.pause();
    }
  } else if (id === request && result.outcome.optionId === "yes") {
    update(" approved");
    const used = { sessionUpdate: "usage_update", used: CONTEXT, size: WINDOW };
    write({ method: "session/update", params: { sessionId, update: used } });
    write({ id: pending, result: { stopReason: "end_turn" } });
    process.stdin.pause();
  }
}

function codex(line: string): void {
  const { method, id, params, result } = JSON.parse(line);
  if (method === "initialize" || method === "model/list") {
    write({ id, result: {} });
  } else if (method === "thread/start") {
    write({ id, result: { thread: { id: threadId } } });
  } else if (method === "turn/start" && (gate === "secret" || gate === "form")) {
    const turn = { id: turnId, status: "inProgress" };
    write({ id, result: { turn } });
    write({ method: "turn/started", params: { threadId, turn } });
    const questions = [
      { id: "host", header: "Host", question: "Which host?", options: null },
      { id: "token", header: "Token", question: "Which token?", isSecret: gate === "secret", options: null },
    ];
    const asked = { threadId, turnId, itemId: "ask", isBlocking: true, questions };
    write({ id: request, method: "item/tool/requestUserInput", params: asked });
  } else if (id === request) {
    // Says how long the token it was given is, which shows it had the token and not what that is.
    const { host, token } = result.answers;
    const delta = `${host.answers[0]} ${token.answers[0].length}`;
    write({ method: "item/agentMessage/delta", params: { threadId, turnId, delta } });
    write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  } else if (method === "turn/start") {
    const turn = { id: turnId, status: "completed" };
    write({ method: "turn/completed", params: { threadId, turn: { ...turn, id: "retired" } } });
    write({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: params.input[0].text } });
    write({ method: "turn/completed", params: { threadId, turn } });
    write({ id, result: { turn } });
    process.stdin.pause();
  }
}
function reply(uuid: string): void {
  const usage = Object.fromEntries([
    ["input_tokens", 1],
    ["output_tokens", 1],
  ]);
  write({ type: "assistant", message: { content: [{ type: "text", text: uuid }] } });
  write({ type: "result", subtype: "success", uuid, result: uuid, usage });
}

/** Ends work of its own in the middle of the turn it was given, and says whose each result is. */
function stray(line: string): void {
  const frame = JSON.parse(line);
  write(frame);
  for (const owner of [null, frame.uuid]) {
    const usage = Object.fromEntries([
      ["input_tokens", 1],
      ["output_tokens", 1],
    ]);
    const owned = Object.fromEntries([["user_message_uuid", owner]]);
    write({ type: "result", subtype: "success", uuid: `result-${owner}`, result: "done", usage, ...owned });
  }
  process.stdin.pause();
}

/** Takes any setting but the model called `unknown`. */
function settings(line: string): void {
  const { request_id: id, request: asked } = JSON.parse(line);
  let answer: Readonly<Record<string, unknown>> = { subtype: "success", response: {} };
  if (asked.model === "unknown") {
    answer = { subtype: "error", error: "no such model" };
  }
  write({ type: "control_response", response: { ...Object.fromEntries([["request_id", id]]), ...answer } });
}

function handover(line: string): void {
  const frame = JSON.parse(line);
  if (frame.uuid === "second") {
    reply("self-started");
  }
  write(frame);
  if (gate === "handover") {
    reply(`reply-${frame.uuid}`);
    if (frame.uuid === "second") {
      process.stdin.pause();
    }
  }
}

function receive(line: string): void {
  if (adapter === "acp") {
    acp(line);
  } else if (adapter === "codex") {
    codex(line);
  } else if (gate === "handover" || gate === "open") {
    handover(line);
  } else if (gate === "settings") {
    settings(line);
  } else if (gate === "stray") {
    stray(line);
  } else {
    const frame = JSON.parse(line);
    write({ ...frame, uuid: "foreign" });
    write(frame);
    write({ type: "assistant", message: { content: [{ type: "text", text: frame.message.content }] } });
    write({ type: "result", subtype: "success", uuid: "result-id", result: "" });
    process.stdin.pause();
  }
}
process.stdin.on("data", (bytes: Uint8Array) => {
  for (const line of lines.push(decoder.decode(bytes, { stream: true }))) {
    receive(line);
  }
});
