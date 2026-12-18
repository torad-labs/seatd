import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import {
  createSteerableAgy,
  isReplayOf,
  promptCalls,
  queueFollowUp,
  sendSuiteToBackground,
  startTurn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What Desktop is told of a message it sent to `seatd-pipe --acp`, as Claude Code tells it with `command_lifecycle`:
 * `queued` as soon as the message is taken in, even while another turn runs, and `started` when its own turn begins,
 * under the uuid Desktop sent. Desktop holds a message sent from another session as accepted only on `queued`
 * (otherwise it reports that the session gave no sign of it), and runs a parked Send now only then.
 */

const PEER_ORIGIN: JsonRecord = { kind: "peer", from: "local_sender" };

function userLine(uuid: string, extra: JsonRecord = {}): JsonRecord {
  return { type: "user", uuid, ...extra, message: { role: "user", content: `message ${uuid}` } };
}

function lifecycleOf(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .filter((frame) => stringField(frame, "type") === "command_lifecycle")
    .map((frame) => `${stringField(frame, "state")}:${stringField(frame, "command_uuid")}`);
}

/** Where in `emitted` a frame `matches` first: Infinity when none does. */
function placeOf(emitted: readonly JsonRecord[], matches: (frame: JsonRecord) => boolean): number {
  const at = emitted.findIndex(matches);
  if (at < 0) {
    return Number.POSITIVE_INFINITY;
  }
  return at;
}

function isLifecycle(state: string, uuid: string): (frame: JsonRecord) => boolean {
  return (frame: JsonRecord): boolean =>
    stringField(frame, "type") === "command_lifecycle" &&
    stringField(frame, "state") === state &&
    stringField(frame, "command_uuid") === uuid;
}

/** A Desktop session on `seatd-pipe --acp` whose first turn runs until the test ends it. */
interface HeldSession {
  readonly emitted: JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  /** What the translator asked `agy`, in order. */
  readonly calls: readonly { readonly method: string }[];
  endFirstTurn(): void;
}

/** Every turn after the first ends at once. */
function openHeldSession(): HeldSession {
  const firstTurn = Promise.withResolvers<AcpAnswer>();
  let isFirstGiven = false;
  const agy = createFakeAgy(async (method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt" && !isFirstGiven) {
      isFirstGiven = true;
      return await firstTurn.promise;
    }
    if (method === "session/prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon", "--session-id=desktop-lifecycle"],
    agy,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  return {
    emitted: harness.emitted,
    stdin,
    running,
    calls: agy.calls,
    endFirstTurn: (): void => firstTurn.resolve({ kind: "result", result: { stopReason: "end_turn" } }),
  };
}

async function initialized(session: HeldSession): Promise<void> {
  session.stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(session.emitted, "init-1") !== undefined, "initialize answered");
}

function resultCount(emitted: readonly JsonRecord[]): number {
  return emitted.filter((frame) => stringField(frame, "type") === "result").length;
}

test("a message sent while a turn runs is told queued at once, and started only when its own turn begins", async () => {
  const session = openHeldSession();
  await initialized(session);
  session.stdin.push(userLine("u-first"));
  await waitUntil(
    () => session.calls.some((call) => call.method === "session/prompt"),
    "the first message's turn running",
  );
  session.stdin.push(userLine("u-waiting", { origin: PEER_ORIGIN }));
  await waitUntil(() => lifecycleOf(session.emitted).includes("queued:u-waiting"), "u-waiting told queued");
  // Still waiting behind the first turn: queued, and nothing more of it.
  expect(lifecycleOf(session.emitted)).toEqual(["queued:u-first", "started:u-first", "queued:u-waiting"]);

  session.endFirstTurn();
  await waitUntil(() => resultCount(session.emitted) === 2, "both messages answered");
  session.stdin.end();
  await session.running;

  expect(lifecycleOf(session.emitted)).toEqual([
    "queued:u-first",
    "started:u-first",
    "queued:u-waiting",
    "started:u-waiting",
  ]);
  const firstResult = placeOf(session.emitted, (frame) => stringField(frame, "type") === "result");
  expect(placeOf(session.emitted, isLifecycle("started", "u-waiting"))).toBeGreaterThan(firstResult);
  // The frame Claude Code writes: its own session id, the one `system/init` names.
  const init = session.emitted.find((frame) => stringField(frame, "subtype") === "init");
  const told = session.emitted.find(isLifecycle("queued", "u-waiting"));
  expect(told).toEqual(
    wireObject([
      ["type", "command_lifecycle"],
      ["command_uuid", "u-waiting"],
      ["state", "queued"],
      ["session_id", stringField(init, "session_id") ?? ""],
    ]),
  );
});

test("a message Desktop did not send under its own uuid is never told of", async () => {
  const session = openHeldSession();
  await initialized(session);
  session.endFirstTurn();
  // `seatd`'s inbox delivers a line with a uuid Desktop never saw; a line with none is given one by the translator.
  session.stdin.push(userLine("inbox-1", { seatdInbox: true }));
  await waitUntil(() => resultCount(session.emitted) === 1, "the inbox message answered");
  session.stdin.push({ type: "user", message: { role: "user", content: "no uuid" } });
  await waitUntil(() => resultCount(session.emitted) === 2, "the message with no uuid answered");
  session.stdin.end();
  await session.running;

  expect(lifecycleOf(session.emitted)).toEqual([]);
});

test("a message folded into the running turn, as agy sessions run, is told queued and shown, and never started", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => {
    firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    return secondPrompt.promise;
  });
  // Steering on, as `acp-process.adapter.ts` runs every session: a message sent while agy works joins its turn.
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  const { emitted } = world.harness;
  sendSuiteToBackground(world);
  queueFollowUp(world);
  await waitUntil(() => promptCalls(agy).length === 2, "the peer's message given to the running turn");
  expect(lifecycleOf(emitted)).toEqual(["queued:u-1", "started:u-1", "queued:u-2"]);
  secondPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultCount(emitted) === 1, "the turn answered");
  world.stdin.end();
  await world.running;

  // Desktop holds it accepted on `queued`, and delivered on its echo; no turn of its own ever starts for it.
  expect(lifecycleOf(emitted)).toEqual(["queued:u-1", "started:u-1", "queued:u-2"]);
  expect(emitted.filter(isReplayOf("u-2"))).toHaveLength(1);
  const results = emitted.filter((frame) => stringField(frame, "type") === "result");
  expect(results.map((frame) => stringField(frame, "user_message_uuid"))).toEqual(["u-1"]);
});
