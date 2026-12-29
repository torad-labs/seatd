import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import {
  type CodexEventsWorld,
  notifyFrom,
  openCodexWorld,
  resultsOf,
  userLine,
} from "./_codex-events-world.ts";
import { type FakeCodex, oneTurnCodex } from "./_codex-fake-server.ts";

/* A Codex turn in which Codex asks the person something, and Desktop's side of the asking. */

const ASK_ID = 41;

interface Scene {
  readonly server: FakeCodex;
  readonly world: CodexEventsWorld;
}

async function working(mode?: string): Promise<Scene> {
  const server = oneTurnCodex();
  const world = await openCodexWorld([server]);
  if (mode !== undefined) {
    setMode(world, mode);
  }
  world.stdin.push(userLine("u-1", "Set it up"));
  await waitUntil(() => server.hasStarted("turn-1"), "turn started");
  return { server, world };
}

function setMode(world: CodexEventsWorld, mode: string): void {
  world.stdin.push(controlLine(`mode-${mode}`, { subtype: "set_permission_mode", mode }));
}

function ask({ server }: Scene, method: string, params: JsonRecord): void {
  server.emit({
    jsonrpc: "2.0",
    id: ASK_ID,
    method,
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "ask-1", ...params },
  });
}

/** The requests Desktop was asked, of the kinds that ask the person. */
function askedOf({ world }: Scene): readonly JsonRecord[] {
  return world.emitted.filter((line) => line.type === "control_request");
}

/** The one thing asked, which stays the only one. */
async function onlyAsk(scene: Scene): Promise<{ readonly id: string; readonly request: JsonRecord }> {
  await waitUntil(() => askedOf(scene).length > 0, "the person asked");
  const [line, ...more] = askedOf(scene);
  if (more.length > 0) {
    throw new Error(`asked ${more.length + 1} times for one request`);
  }
  return { id: stringField(line, "request_id") ?? "", request: recordField(line, "request") ?? {} };
}

function answer({ world }: Scene, id: string, response: JsonRecord): void {
  world.stdin.push({
    type: "control_response",
    response: { subtype: "success", response, ...wireObject([["request_id", id]]) },
  });
}

function withdrawnIn({ world }: Scene): readonly unknown[] {
  return world.emitted
    .filter((line) => line.type === "control_cancel_request")
    .map((line) => line.request_id);
}

/** What Desktop's request was answered, once it is. */
async function answerTo({ world }: Scene, requestId: string): Promise<JsonRecord | undefined> {
  await waitUntil(() => findControlReply(world.emitted, requestId) !== undefined, `${requestId} answered`);
  return findControlReply(world.emitted, requestId);
}

/** How each row that ended was said to end. */
function rowEndsOf({ world }: Scene): readonly unknown[] {
  return world.emitted.filter((line) => line.subtype === "task_notification").map((line) => line.status);
}

/** The turn ends and the session closes; whatever was still to come has come. */
async function close({ server, world }: Scene): Promise<void> {
  notifyFrom(server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "turn over");
  world.stdin.end();
  await world.running;
}

/** The result of the card the session drew, as Desktop's conversation shows it. */
function drawnResultOf({ world }: Scene, toolUseId: string): unknown {
  return world.emitted
    .filter((line) => line.type === "user")
    .flatMap((line) => {
      const content = recordField(line, "message")?.content;
      if (Array.isArray(content)) {
        return content.filter(isJsonRecord);
      }
      return [];
    })
    .find((block) => block.tool_use_id === toolUseId)?.content;
}

export type { Scene };
export {
  ASK_ID,
  answer,
  answerTo,
  ask,
  askedOf,
  close,
  drawnResultOf,
  onlyAsk,
  rowEndsOf,
  setMode,
  withdrawnIn,
  working,
};
