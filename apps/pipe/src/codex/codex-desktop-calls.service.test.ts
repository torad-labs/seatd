import { expect, jest, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import type { SdkCaller } from "../acp/acp-sdk-bridge.types.ts";
import {
  type CodexEventsWorld,
  notifyFrom,
  openCodexWorld,
  resultsOf,
  userLine,
} from "./_codex-events-world.ts";
import { createFakeCodex, type FakeCodex } from "./_codex-fake-server.ts";

/*
 * Codex's calls on Desktop's own servers. Desktop may be asking the person, so a call waits as long as Codex does;
 * when Codex gives one up, Desktop is told, and what Desktop says of it afterwards answers nothing.
 */

const CALL_ID = 7;
/** Longer than any limit the session once had for a call on Desktop. */
const AN_HOUR_MS = 3_600_000;
const CALL: JsonRecord = {
  jsonrpc: "2.0",
  id: CALL_ID,
  method: "tools/call",
  params: { name: "ask_person", arguments: {} },
};

interface Scene {
  readonly server: FakeCodex;
  readonly world: CodexEventsWorld;
}

/** A session with one of Desktop's own servers, in a turn. */
async function calling(): Promise<Scene> {
  const server = createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    return { kind: "result", result: { turn: { id: "turn-1" } } };
  });
  const world = await openCodexWorld([server], ["ccd_session"]);
  world.stdin.push(userLine("u-1", "Ask me"));
  await waitUntil(() => server.hasStarted("turn-1"), "turn started");
  return { server, world };
}

/** Codex's side of a message: the connection of its own it came on. */
function callerIn(session: string, signal = new AbortController().signal): SdkCaller {
  return { session, signal };
}

interface Handed {
  readonly requestId: JsonValue | undefined;
  readonly message: JsonRecord;
}

/** What Desktop was sent for its own servers: each message, and the request it came in. */
function handedOf({ world }: Scene): readonly Handed[] {
  return world.emitted.flatMap((line) => {
    const message = recordField(recordField(line, "request"), "message");
    if (message === undefined) {
      return [];
    }
    return [{ requestId: line.request_id, message }];
  });
}

function desktopReplies({ world }: Scene, call: Handed | undefined, text: string): void {
  const reply = { jsonrpc: "2.0", id: call?.message.id, result: { content: [{ type: "text", text }] } };
  const response = wireObject([
    ["subtype", "success"],
    ["request_id", call?.requestId],
    ["response", wireObject([["mcp_response", reply]])],
  ]);
  world.stdin.push({ type: "control_response", response });
}

function cancelledIn({ world }: Scene): readonly unknown[] {
  return world.emitted
    .filter((line) => line.type === "control_cancel_request")
    .map((line) => line.request_id);
}

async function close({ server, world }: Scene): Promise<void> {
  notifyFrom(server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "turn over");
  world.stdin.end();
  await world.running;
}

test("a call waits for Desktop as long as it takes, and two calls numbered alike each get their own reply", async () => {
  const scene = await calling();
  let first: Promise<JsonRecord | undefined>;
  let second: Promise<JsonRecord | undefined>;
  jest.useFakeTimers();
  try {
    // Two of Codex's connections number their calls alike.
    first = scene.world.forward("ccd_session", CALL);
    second = scene.world.forward("ccd_session", CALL);
    await Promise.resolve();
    jest.advanceTimersByTime(AN_HOUR_MS);
  } finally {
    jest.useRealTimers();
  }
  await waitUntil(() => handedOf(scene).length === 2, "both calls at Desktop");
  const [one, two] = handedOf(scene);
  expect(one?.message.id).not.toBe(two?.message.id);
  desktopReplies(scene, two, "second");
  desktopReplies(scene, one, "first");
  desktopReplies(scene, one, "again");
  expect(await first).toMatchObject({ id: CALL_ID, result: { content: [{ text: "first" }] } });
  expect(await second).toMatchObject({ id: CALL_ID, result: { content: [{ text: "second" }] } });
  await close(scene);
  expect(cancelledIn(scene)).toEqual([]);
});

const TOLD: JsonRecord = {
  jsonrpc: "2.0",
  method: "notifications/cancelled",
  params: { requestId: CALL_ID, reason: "timed out" },
};

/** The ways Codex gives a call up. It hangs up on the call in the end, whichever it was. */
const GIVEN_UP: Readonly<Record<string, (scene: Scene) => unknown>> = {
  "says so, twice": async ({ world }: Scene): Promise<void> => {
    await world.forward("ccd_session", TOLD, callerIn("own"));
    await world.forward("ccd_session", TOLD, callerIn("own"));
  },
  dies: ({ server }: Scene): void => server.closeIncoming(),
  "hangs up": (): void => undefined,
};

test("a call Codex gives up on is cancelled at Desktop once, and Desktop's late reply answers nothing", async () => {
  for (const [how, giveUp] of Object.entries(GIVEN_UP)) {
    const scene = await calling();
    const caller = new AbortController();
    const reply = scene.world.forward("ccd_session", CALL, callerIn("own", caller.signal));
    await waitUntil(() => handedOf(scene).length === 1, "the call at Desktop");
    const [call] = handedOf(scene);
    await giveUp(scene);
    if (how === "hangs up") {
      caller.abort();
    }
    await reply;
    caller.abort();
    desktopReplies(scene, call, "late");
    await close(scene);
    const told = handedOf(scene).slice(1);
    expect(
      told.map(({ message }) => message),
      how,
    ).toEqual([
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: call?.message.id, reason: expect.any(String) },
      },
    ]);
    expect(cancelledIn(scene), how).toEqual([call?.requestId]);
  }
});

test("stopping the turn cancels the calls Codex drops and no other: a subagent's call, numbered alike, is still answered", async () => {
  const scene = await calling();
  const subagents = scene.world.forward("ccd_session", CALL, callerIn("subagent"));
  const own = scene.world.forward("ccd_session", CALL, callerIn("own"));
  await waitUntil(() => handedOf(scene).length === 2, "both calls at Desktop");
  const [first, second] = handedOf(scene);
  notifyFrom(scene.server, "turn/completed", { turn: { id: "turn-1", status: "interrupted" } });
  await waitUntil(() => resultsOf(scene.world).length === 1, "turn stopped");
  expect(cancelledIn(scene)).toEqual([]);
  await scene.world.forward("ccd_session", TOLD, callerIn("own"));
  expect(await own).toBeUndefined();
  expect(cancelledIn(scene)).toEqual([second?.requestId]);
  desktopReplies(scene, first, "yes");
  expect(await subagents).toMatchObject({ id: CALL_ID, result: { content: [{ text: "yes" }] } });
  await close(scene);
  expect(cancelledIn(scene)).toEqual([second?.requestId]);
});
