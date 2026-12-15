import {
  asObject,
  type Json,
  type JsonObject,
  listOf,
  objectOf,
  parsed,
  textOf,
} from "./_acp-fake-agy-json.ts";
import { connectMcpServers } from "./_acp-fake-agy-mcp.ts";
import { cancelSubagent } from "./_acp-fake-agy-subagents.ts";
import { complain, type HeldPrompt, send, shell, type World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * The stand-in `agy`'s side of ACP (`_acp-fake-agy.adapter.ts`): it answers the session's requests as `agy acp`
 * does, holds each prompt open until the test ends it or the session cancels it, hands a cancel that names a
 * subagent's conversation to that subagent (`_acp-fake-agy-subagents.ts`), asks the session what the test tells it to
 * ask, and writes its transcript of a conversation where `agy` keeps it.
 */

const NOTICE_MARK = "Session setup notice from Seatd";
const NOT_FOUND = -32_002;
const METHOD_NOT_FOUND = -32_601;
const ROSTER: JsonObject = {
  configOptions: [
    {
      id: "model",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-argon", name: "Gemini 4 Argon" },
      ],
    },
    { id: "thought_level", currentValue: "medium", options: [{ value: "medium", name: "Medium" }] },
  ],
  models: { availableModels: [{ modelId: "gemini-4-neon-medium" }, { modelId: "gemini-4-argon-medium" }] },
};

/** `agy`'s transcript of a conversation, under the folder the test's world gave and nowhere else. */
function transcriptOf(world: World, sessionId: string): string {
  return `${world.brain}/${sessionId}/.system_generated/logs/transcript.jsonl`;
}

function appendTranscript(
  world: World,
  line: { readonly sessionId: string | undefined; readonly record: JsonObject },
): void {
  const path = transcriptOf(world, line.sessionId ?? world.sessionId ?? "");
  shell('mkdir -p "$(dirname "$2")" && printf \'%s\\n\' "$1" >> "$2"', [JSON.stringify(line.record), path]);
}

function sessionMarkOf(world: World, sessionId: string): string {
  return `${world.control}/sessions/${sessionId}`;
}

async function openSession(world: World, sessionId: string): Promise<void> {
  world.sessionId = sessionId;
  await Bun.write(sessionMarkOf(world, sessionId), "");
  shell('mkdir -p "$(dirname "$1")" && : >> "$1"', [transcriptOf(world, sessionId)]);
  send({
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
  });
}

function promptTextOf(params: JsonObject | undefined): string {
  return listOf(params, "prompt")
    .map((block) => textOf(asObject(block), "text") ?? "")
    .join("");
}

/** Ends every open prompt `ending.wanted` takes, with `ending.stopReason`. */
function endPrompts(
  world: World,
  ending: { readonly stopReason: string; wanted(prompt: HeldPrompt): boolean },
): void {
  for (const prompt of world.prompts) {
    if (prompt.isOpen && ending.wanted(prompt)) {
      prompt.isOpen = false;
      send({ id: prompt.id, result: { stopReason: ending.stopReason } });
    }
  }
}

function holdPrompt(world: World, id: Json, params: JsonObject | undefined): void {
  const text = promptTextOf(params);
  const sessionId = textOf(params, "sessionId") ?? world.sessionId ?? "";
  world.prompts.push({ id, sessionId, text, isNotice: text.includes(NOTICE_MARK), isOpen: true });
  connectMcpServers(world).catch((error: unknown) => complain(`MCP connect failed: ${String(error)}`));
}

async function resumeSession(world: World, id: Json, sessionId: string): Promise<void> {
  if (await Bun.file(sessionMarkOf(world, sessionId)).exists()) {
    send({ id, result: { ...ROSTER } });
    await openSession(world, sessionId);
  } else {
    send({ id, error: { code: NOT_FOUND, message: `conversation ${sessionId} not found` } });
  }
}

async function answerRequest(world: World, message: JsonObject): Promise<void> {
  const id = message.id ?? null;
  const method = textOf(message, "method") ?? "";
  const params = objectOf(message, "params");
  world.requests.push({ method, params: params ?? {} });
  if (method === "initialize") {
    const capabilities = {
      promptCapabilities: { image: true },
      _meta: { antigravity: { systemPrompt: { append: true } } },
    };
    send({ id, result: { protocolVersion: 1, agentCapabilities: capabilities } });
  } else if (method === "session/new") {
    const sessionId = crypto.randomUUID();
    send({ id, result: { sessionId, ...ROSTER } });
    await openSession(world, sessionId);
  } else if (method === "session/resume") {
    await resumeSession(world, id, textOf(params, "sessionId") ?? "");
  } else if (method === "session/prompt") {
    holdPrompt(world, id, params);
  } else if (method.startsWith("session/")) {
    send({ id, result: {} });
  } else {
    send({ id, error: { code: METHOD_NOT_FOUND, message: `unsupported method ${method}` } });
  }
}

/** One line from the session: its answer to something asked, a notification, or a request. */
async function takeLine(world: World, line: string): Promise<void> {
  const message = parsed(line);
  if (message === undefined) {
    return;
  }
  const method = textOf(message, "method");
  if (method === undefined) {
    const asked = textOf(message, "id") ?? "";
    const waiting = world.asked.get(asked);
    world.asked.delete(asked);
    waiting?.(message);
  } else if (message.id === undefined) {
    world.requests.push({ method, params: objectOf(message, "params") ?? {} });
    if (method === "session/cancel") {
      const sessionId = textOf(objectOf(message, "params"), "sessionId");
      endPrompts(world, {
        stopReason: "cancelled",
        wanted: (prompt: HeldPrompt): boolean => sessionId === undefined || prompt.sessionId === sessionId,
      });
      cancelSubagent(world, sessionId);
    }
  } else {
    await answerRequest(world, message);
  }
}

/** Asks the session something, as `agy` asks leave for a tool; the session's answer. */
function ask(
  world: World,
  cue: { readonly method: string; readonly params: JsonObject },
): Promise<JsonObject> {
  world.nextAsk += 1;
  const id = `fake-agy-ask-${world.nextAsk}`;
  const answered = Promise.withResolvers<JsonObject>();
  world.asked.set(id, answered.resolve);
  send({ id, method: cue.method, params: { sessionId: world.sessionId ?? "", ...cue.params } });
  return answered.promise;
}

export { appendTranscript, ask, endPrompts, takeLine };
