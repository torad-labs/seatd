import { expect, test } from "bun:test";
import { readPipeAction } from "@seatd/protocol/pipe-actions";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { acceptsPayload } from "@seatd/protocol/pipe-interfaces-catalog";
import { ACP_CATALOG } from "../adapters-v2/acp/rpc-catalog.policy.ts";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import {
  DESKTOP_FULL_CATALOG,
  factEvent,
  fieldOfFirst,
  INCOMPATIBLE_CATALOG,
  makeFact,
  parseFrames,
  requireAction,
} from "./_translator-test-fixtures.ts";
import { ACP_REQUIREMENTS, acpTranslator } from "./acp-translator.service.ts";
import { translatorContract } from "./pipe-translator.contract.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";
import { openTranslator } from "./pipe-translator.service.ts";
import { wireObject } from "./translator-wire.policy.ts";

const RPC_PROMPT_ID = 3;
const RPC_CANCEL_PROMPT_ID = 9;

function claudePermissionChunk(inputId: string): string {
  return [
    JSON.stringify({ type: "user", uuid: inputId, message: { role: "user", content: "Explain pipes" } }),
    JSON.stringify(
      wireObject([
        ["type", "control_request"],
        ["request_id", "perm-req-1"],
        [
          "request",
          wireObject([
            ["subtype", "can_use_tool"],
            ["tool_name", "Bash"],
            ["tool_use_id", "tool-1"],
            ["input", { command: "ls" }],
          ]),
        ],
      ]),
    ),
  ]
    .join("\n")
    .concat("\n");
}

function claudeFinishChunk(inputId: string): string {
  return [
    JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Pipes publish typed facts." }] },
    }),
    JSON.stringify(
      wireObject([
        ["type", "result"],
        ["subtype", "success"],
        ["is_error", false],
        ["user_message_uuid", inputId],
        ["result", "Pipes publish typed facts."],
      ]),
    ),
  ]
    .join("\n")
    .concat("\n");
}

async function feedFacts(
  session: TranslatorSession,
  facts: readonly AdapterFact[],
  counter: { seq: number },
): Promise<Fields[]> {
  const frames: Fields[] = [];
  for (const fact of facts) {
    counter.seq += 1;
    frames.push(...parseFrames((await session.onStream(factEvent(fact, counter.seq))).frames));
  }
  return frames;
}

translatorContract("acpTranslator", {
  create: () => acpTranslator({ model: "claude-sonnet", effort: "high" }),
  compatibleCatalog: claudeStreamAdapter("editor").catalog,
  incompatibleCatalog: INCOMPATIBLE_CATALOG,
  clientLine: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "session/prompt",
    params: { sessionId: "sess-1", prompt: [{ type: "text", text: "ping" }] },
  }),
  streamEvent: factEvent(
    makeFact("1.1", "turnOpened", { payload: { turn: "1:t1", opener: "acp-input:1:1" } }),
    1,
  ),
  staleFactEvent: factEvent(
    makeFact("1.2", "turnEnded", {
      parents: ["1.1"],
      payload: {
        turn: "1:t1",
        opener: "acp-input:1:1",
        contributors: [],
        unconfirmed: [],
        status: "succeeded",
        reply: "stale",
      },
    }),
    2,
  ),
});

async function handshakeEditor(
  session: TranslatorSession,
): Promise<{ readonly protocolVersion: unknown; readonly sessionId: unknown }> {
  const initLine = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: 1 },
  });
  const newLine = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/work" } });
  const initFrames = (await session.onClient(initLine)).frames;
  const newFrames = (await session.onClient(newLine)).frames;
  const protocolVersion = fieldOfFirst(initFrames, "result", "protocolVersion");
  const sessionId = fieldOfFirst(newFrames, "result", "sessionId");
  return { protocolVersion, sessionId };
}

test("acpTranslator drives claudeStreamAdapter end to end over @1 facts and actions", async () => {
  const adapter = claudeStreamAdapter("editor");
  expect((await adapter.driver.initialize(1)).outcome).toBe("accepted");
  const opened = await openTranslator(acpTranslator({ model: "claude-sonnet" }), {
    source: "pipe:claude-via-acp",
    sessionId: "acp-sess-1",
    actor: "editor",
    generation: 1,
    catalog: adapter.catalog,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const { session } = opened;
  const counter = { seq: 0 };
  try {
    expect(await handshakeEditor(session)).toEqual({ protocolVersion: 1, sessionId: "acp-sess-1" });
    const promptLine = JSON.stringify({
      jsonrpc: "2.0",
      id: RPC_PROMPT_ID,
      method: "session/prompt",
      params: { sessionId: "acp-sess-1", prompt: [{ type: "text", text: "Explain pipes" }] },
    });
    const inputAction = requireAction((await session.onClient(promptLine)).actions);
    expect(readPipeAction(inputAction.pipeAction).ok).toBe(true);
    const driverAct = await adapter.driver.act(inputAction);
    const obs1 = await adapter.driver.receive({
      generation: 1,
      chunk: claudePermissionChunk(inputAction.id),
    });
    const frames1 = await feedFacts(session, [...driverAct.facts, ...obs1.facts], counter);
    const permRpc = frames1.find((frame) => frame.method === "session/request_permission");
    expect(permRpc?.params).toMatchObject({ toolCall: { rawInput: { command: "ls" } } });

    const allowLine = JSON.stringify({
      jsonrpc: "2.0",
      id: permRpc?.id,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    const approval = requireAction((await session.onClient(allowLine)).actions);
    const prompt = obs1.facts.find((fact) => fact.name === "promptOpened");
    expect(prompt?.payload.callFingerprint).toBeString();
    expect(approval.pipeAction.payload).toMatchObject({ callFingerprint: prompt?.payload.callFingerprint });
    expect((await adapter.driver.act(approval)).outcome).toBe("accepted");

    const obs2 = await adapter.driver.receive({ generation: 1, chunk: claudeFinishChunk(inputAction.id) });
    const frames2 = await feedFacts(session, obs2.facts, counter);
    expect(frames2[0]?.method).toBe("session/update");
    expect(frames2[1]).toEqual({ jsonrpc: "2.0", id: RPC_PROMPT_ID, result: { stopReason: "end_turn" } });
    expect(ACP_REQUIREMENTS.requiredActions).toEqual(["input"]);
  } finally {
    await session.close();
    await adapter.driver.close();
  }
});

test("an editor that declines a question, or fails at it, declines it for the program, and an empty form is an answer", async () => {
  for (const [reply, outcome] of [
    [{ result: { action: "decline" } }, "withdrawn"],
    [{ result: { action: "cancel" } }, "withdrawn"],
    [{ error: { code: -32_600, message: "no forms here" } }, "withdrawn"],
    [{ result: { action: "accept" } }, "answered"],
  ] as const) {
    const adapter = claudeStreamAdapter("editor");
    await adapter.driver.initialize(1);
    const { catalog } = adapter;
    const at = { source: "pipe:acp-form", sessionId: "s", actor: "editor", generation: 1, catalog };
    const opened = await openTranslator(acpTranslator(), at);
    if (!opened.ok) {
      throw new Error(opened.negotiation.reason);
    }
    const { session } = opened;
    const chunk = claudePermissionChunk("i").replace('"Bash"', '"AskUserQuestion"');
    const { facts } = await adapter.driver.receive({ generation: 1, chunk });
    const [asked] = await feedFacts(session, facts, { seq: 0 });
    const line = JSON.stringify({ jsonrpc: "2.0", id: asked?.id, ...reply });
    const action = requireAction((await session.onClient(line)).actions);
    // An adapter may ask for `answers` in its catalog, also of an answer that gives none.
    expect(acceptsPayload(DESKTOP_FULL_CATALOG.actions, "question", action.payload)).toBe(true);
    const settled = await adapter.driver.act(action);
    expect(settled.facts).toMatchObject([{ name: "promptSettled", payload: { outcome } }]);
    await session.close();
    await adapter.driver.close();
  }
});

test("acpTranslator handles session/cancel and fails open prompts on generation replacement", async () => {
  const adapter = claudeStreamAdapter("editor");
  const opened = await openTranslator(acpTranslator(), {
    source: "pipe:acp-cancel",
    sessionId: "acp-sess-2",
    actor: "editor",
    generation: 1,
    catalog: adapter.catalog,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const { session } = opened;
  const pending = await session.onClient(
    JSON.stringify({
      jsonrpc: "2.0",
      id: RPC_CANCEL_PROMPT_ID,
      method: "session/prompt",
      params: { sessionId: "acp-sess-2", prompt: [{ type: "text", text: "work" }] },
    }),
  );
  const foreign = await session.onStream({
    kind: "outcome",
    child: 1,
    seq: 1,
    at: 1,
    receipt: {
      sender: "other",
      id: requireAction(pending.actions).id,
      generation: 1,
      seq: 1,
      outcome: "refused",
    },
  });
  expect(foreign.frames).toEqual([]);
  await session.onStream(
    factEvent(makeFact("f1", "turnOpened", { payload: { turn: "1:t1", opener: "acp-input:1:1" } }), 1),
  );
  const cancelled = await session.onClient(
    JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "acp-sess-2" } }),
  );
  expect(requireAction(cancelled.actions).name).toBe("interrupt");

  const replaced = await session.replace(2, adapter.catalog);
  const [errFrame] = parseFrames(replaced.frames);
  expect(errFrame?.id).toBe(RPC_CANCEL_PROMPT_ID);
  expect(fieldOfFirst(replaced.frames, "error", "message")).toBe("generation replaced");
  await session.close();
  await adapter.driver.close();
});

function rpc(id: number, method: string, params: Fields): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

test("an editor is told the modes its program takes, and each it sets is answered with what the program said", async () => {
  const { catalog } = claudeStreamAdapter("editor");
  const at = { source: "pipe:acp-mode", sessionId: "s", actor: "editor", generation: 1, catalog };
  const opened = await openTranslator(acpTranslator(), at);
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const { session } = opened;
  const described = await session.onClient(rpc(1, "session/new", {}));
  expect(fieldOfFirst(described.frames, "result", "modes")).toMatchObject({
    currentModeId: "default",
    availableModes: [{ id: "default" }, { id: "acceptEdits" }, { id: "plan" }, { id: "bypassPermissions" }],
  });

  for (const [id, receipt, answer] of [
    [2, { outcome: "applied" }, { result: {} }],
    [
      3,
      {
        outcome: "refused",
        reason: "driver_refused",
        failure: { kind: "refused", words: "not in this mode" },
      },
      { error: { message: "not in this mode" } },
    ],
  ] as const) {
    const line = rpc(id, "session/set_mode", { modeId: "plan" });
    const asked = requireAction((await session.onClient(line)).actions);
    expect(asked).toMatchObject({ name: "set_mode", payload: { value: "plan", mode: "plan" } });
    const said = await session.onStream({
      kind: "outcome",
      child: 1,
      seq: id,
      at: id,
      receipt: { sender: "editor", id: asked.id, generation: 1, seq: id, ...receipt },
    });
    expect(parseFrames(said.frames)).toMatchObject([{ id, ...answer }]);
  }
  const now = await session.onClient(rpc(RPC_CANCEL_PROMPT_ID, "session/new", {}));
  expect(fieldOfFirst(now.frames, "result", "modes")).toMatchObject({ currentModeId: "plan" });
  await session.close();
});

test("an editor that asks before an ACP agent has opened is answered with the modes that agent names", async () => {
  const at = { source: "pipe:acp-own", sessionId: "s", actor: "editor", generation: 1, catalog: ACP_CATALOG };
  const modes = { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }] };
  for (const [payload, told] of [
    [{ status: "ready", session: "n", modes }, modes],
    [{ status: "failed", reason: "sign in first" }, undefined],
  ] as const) {
    const opened = await openTranslator(acpTranslator(), at);
    if (!opened.ok) {
      throw new Error(opened.negotiation.reason);
    }
    const { session } = opened;
    expect((await session.onClient(rpc(2, "session/new", {}))).frames).toEqual([]);
    const { frames } = await session.onStream(factEvent(makeFact("s1", "session", { payload }), 1));
    expect(fieldOfFirst(frames, "result", "sessionId")).toBe("s");
    expect(fieldOfFirst(frames, "result", "modes")).toEqual(told);
    await session.close();
  }
});
