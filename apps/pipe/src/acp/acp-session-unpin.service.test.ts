import { expect, test } from "bun:test";
import type { AgyUnpinOutcome } from "../adapters/agy-state/agy-pinned-servers.sqlite.ts";
import { callsOf, promptTextOf } from "./_acp-brief-scene.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import type { AcpAnswer, AcpMcpServer, AcpSessionDeps, AcpSessionMapping, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A Gemini conversation created by a build that handed Desktop's servers over ACP keeps them, at its creating
 * launcher's dead bridge, in `agy`'s own store. Taken out of the store before the resume, they no longer stand in
 * for the MCP folder's servers, so the same conversation goes on with its own memory instead of a new one handed the
 * transcript (proved with agy 1.5.23 on copies of real conversations, December 2026). This protects that such a
 * conversation is resumed once its store is clean, that every open that can read the store looks at it again rather
 * than at an earlier open's word, that one that may not read it (`--agy-reads=off`) resumes a conversation an earlier
 * open found clean, and that it is handed over as before when its store cannot be made clean.
 */

const DESKTOP_SESSION = "claude-sess-1";
const OLD_AGY = "agy-old-1";
const PRIOR_TRANSCRIPT = [
  JSON.stringify({
    type: "user",
    uuid: "prior-u1",
    parentUuid: null,
    sessionId: DESKTOP_SESSION,
    message: { role: "user", content: "We are shipping seatd." },
  }),
  JSON.stringify({
    type: "assistant",
    uuid: "prior-a1",
    parentUuid: "prior-u1",
    sessionId: DESKTOP_SESSION,
    message: { role: "assistant", content: [{ type: "text", text: "Release notes drafted." }] },
  }),
].join("\n");
const DEAD_BRIDGE: JsonRecord = { name: "ccd_turn", url: "http://127.0.0.1:44829/mcp/ccd_turn" };

/** `agy`'s store: the servers each conversation it knows holds from when it was created. */
type AgyStore = Map<string, readonly JsonRecord[]>;

function worldOf(options: {
  readonly mapping: AcpSessionMapping;
  /** What taking the dead servers out of the store does; none for a launcher that cannot. */
  unpin?(store: AgyStore, id: string): AgyUnpinOutcome;
}): {
  readonly deps: AcpSessionDeps;
  readonly store: AgyStore;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly agy: ReturnType<typeof createFakeAgy>;
} {
  const store: AgyStore = new Map([[OLD_AGY, [DEAD_BRIDGE]]]);
  const agy = createFakeAgy((method, params): AcpAnswer => {
    const sessionId = stringField(params, "sessionId");
    if (method === "session/resume" && (sessionId === undefined || !store.has(sessionId))) {
      return { kind: "refused", code: -32_004, message: "session not found" };
    }
    if (method === "session/resume") {
      return { kind: "result", result: { ...ROSTER_RESULT, sessionId } };
    }
    if (method === "session/new") {
      store.set("agy-new-1", []);
      return { kind: "result", result: { ...ROSTER_RESULT, sessionId: "agy-new-1" } };
    }
    if (method === "session/prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: [`--resume=${DESKTOP_SESSION}`, "--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscript: PRIOR_TRANSCRIPT,
    initialMappings: new Map([[DESKTOP_SESSION, options.mapping]]),
  });
  const { unpin } = options;
  const deps: AcpSessionDeps = {
    ...harness.deps,
    agyRegistration: { write: (_servers: readonly AcpMcpServer[]): void => undefined },
    mcpGateMs: 1,
    ...(unpin !== undefined && {
      unpinAgyConversation: (id: string): Promise<AgyUnpinOutcome> => Promise.resolve(unpin(store, id)),
    }),
  };
  return { deps, store, harness, agy };
}

async function runTurn(deps: AcpSessionDeps, text: string): Promise<void> {
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_turn"] }));
  stdin.push({ type: "user", uuid: `u-${text}`, message: { role: "user", content: text } });
  stdin.end();
  await running;
}

/** The real store's answer: a conversation with bridge servers comes out clean, without them. */
function unpinnedInStore(store: AgyStore, id: string): AgyUnpinOutcome {
  const held = store.get(id) ?? [];
  store.set(id, []);
  return { kind: "clean", removed: held.length };
}

test("a conversation that holds a dead launcher's servers is cleaned in agy's store and resumed with its own memory", async () => {
  const world = worldOf({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", hasPinnedServers: true },
    unpin: unpinnedInStore,
  });
  await runTurn(world.deps, "Ship it");

  expect(world.store.get(OLD_AGY)).toEqual([]);
  expect(callsOf(world.agy, "session/resume").map((call) => call.sessionId)).toContain(OLD_AGY);
  expect(callsOf(world.agy, "session/new")).toEqual([]);
  // Its own conversation remembers the earlier turns: only what came after them is sent.
  const typed = callsOf(world.agy, "session/prompt").map(promptTextOf).at(-1) ?? "";
  expect(typed).toContain("Ship it");
  expect(typed).not.toContain("We are shipping seatd.");
  expect(world.harness.sessionMappings.get(DESKTOP_SESSION)).toEqual({
    agySessionId: OLD_AGY,
    lastSyncedUuid: "u-Ship it",
    hasPinnedServers: false,
  });
});

test("a conversation found holding the servers again at a later open is cleaned again before it resumes", async () => {
  const first = worldOf({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", hasPinnedServers: true },
    unpin: unpinnedInStore,
  });
  await runTurn(first.deps, "Ship it");
  const leftByFirst = first.harness.sessionMappings.get(DESKTOP_SESSION);
  if (leftByFirst === undefined) {
    throw new Error("the first open left no record");
  }
  // The store holds the dead servers again, whatever put them there: the map's record does not speak for it.
  const next = worldOf({ mapping: leftByFirst, unpin: unpinnedInStore });
  await runTurn(next.deps, "And the notes");

  expect(next.store.get(OLD_AGY)).toEqual([]);
  expect(callsOf(next.agy, "session/resume").map((call) => call.sessionId)).toContain(OLD_AGY);
  expect(callsOf(next.agy, "session/new")).toEqual([]);
});

test("a conversation no record speaks for is cleaned and resumed the same way", async () => {
  const world = worldOf({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1" },
    unpin: unpinnedInStore,
  });
  await runTurn(world.deps, "Ship it");

  expect(callsOf(world.agy, "session/resume").map((call) => call.sessionId)).toContain(OLD_AGY);
  expect(callsOf(world.agy, "session/new")).toEqual([]);
  expect(world.harness.sessionMappings.get(DESKTOP_SESSION)?.hasPinnedServers).toBe(false);
});

test("a conversation an earlier open found clean is resumed by a launch that may not read agy's store", async () => {
  const first = worldOf({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", hasPinnedServers: true },
    unpin: unpinnedInStore,
  });
  await runTurn(first.deps, "Ship it");
  const leftByFirst = first.harness.sessionMappings.get(DESKTOP_SESSION);
  if (leftByFirst === undefined) {
    throw new Error("the first open left no record");
  }
  const next = worldOf({
    mapping: leftByFirst,
    unpin: () => ({ kind: "kept", reason: "agy's own files are not opened here (--agy-reads=off)" }),
  });
  await runTurn(next.deps, "And the notes");

  expect(callsOf(next.agy, "session/resume").map((call) => call.sessionId)).toContain(OLD_AGY);
  expect(callsOf(next.agy, "session/new")).toEqual([]);
});

test("a conversation whose store cannot be made clean is left as it was and goes on in a new one, as before", async () => {
  const world = worldOf({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", hasPinnedServers: true },
    unpin: () => ({ kind: "kept", reason: "its metadata is not the protobuf agy writes" }),
  });
  await runTurn(world.deps, "Ship it");

  expect(world.store.get(OLD_AGY)).toEqual([DEAD_BRIDGE]);
  expect(callsOf(world.agy, "session/resume").map((call) => call.sessionId)).not.toContain(OLD_AGY);
  expect(callsOf(world.agy, "session/new")).toHaveLength(1);
  expect(callsOf(world.agy, "session/prompt").map(promptTextOf).at(-1)).toContain("We are shipping seatd.");
});
