import { expect, test } from "bun:test";
import { isAdapterCatalog } from "@seatd/protocol/pipe-interfaces-catalog";
import { ACP_CATALOG } from "./acp/rpc-catalog.policy.ts";
import {
  AGENT_TURN_INTERFACE,
  agentTurnCatalogOf,
  boundText,
  classifyAgentTurnAction,
  formatPromptText,
  LAUNCHER_CONTROL_ACTIONS,
  mapTurnOutcome,
  parseCancelTurnPayload,
  parsePromptPayload,
  parseSteerPayload,
  parseStructuredResult,
} from "./agent-turn.policy.ts";
import { CATALOG, catalogOf } from "./claude-catalog.policy.ts";

const SHORT_BOUND = 4;
const INVALID_REASON_NUMBER = 42;

test("agentTurnCatalogOf advertises seatd/agent-turn@1 and strips raw launcher controls", () => {
  for (const base of [ACP_CATALOG, CATALOG, catalogOf("codex")]) {
    const catalog = agentTurnCatalogOf(base);
    expect(isAdapterCatalog(catalog)).toBe(true);
    expect(catalog.interfaces).toContain(AGENT_TURN_INTERFACE);
    expect(catalog.evidenceKinds).toContain("protocol");
    expect(Object.keys(catalog.actions)).toContain("prompt");
    expect(Object.keys(catalog.actions)).toContain("steer");
    expect(Object.keys(catalog.actions)).toContain("cancelTurn");
    expect(Object.keys(catalog.facts)).toContain("turn.started");
    expect(Object.keys(catalog.facts)).toContain("turn.tool");
    expect(Object.keys(catalog.facts)).toContain("turn.output");
    expect(Object.keys(catalog.facts)).toContain("turn.completed");
    expect(Object.keys(catalog.facts)).toContain("application");
    for (const forbidden of LAUNCHER_CONTROL_ACTIONS) {
      expect(catalog.actions[forbidden]).toBeUndefined();
    }
  }
});

test("classifyAgentTurnAction separates managed turn actions from launcher-control impersonation", () => {
  expect(classifyAgentTurnAction("prompt")).toBe("prompt");
  expect(classifyAgentTurnAction("steer")).toBe("steer");
  expect(classifyAgentTurnAction("cancelTurn")).toBe("cancelTurn");
  for (const forbidden of [
    "switchModel",
    "pipeSetModel",
    "desktopSetModel",
    "set_model",
    "set_effort",
    "set_mode",
    "open",
    "launcherTakeover",
    "adopt",
    "replace",
    "register",
    "permission",
    "question",
    "answer_prompt",
    "answer_question",
    "input",
    "interrupt",
  ]) {
    expect(classifyAgentTurnAction(forbidden)).toBe("launcher_control");
  }
  expect(classifyAgentTurnAction("unknownVerb")).toBe("unsupported");
});

test("payload parsers accept valid objects and reject missing or wrong-typed fields", () => {
  expect(
    parsePromptPayload({
      brief: "Run checks",
      context: { branch: "main" },
      expectedSchema: { type: "object" },
    }),
  ).toEqual({
    brief: "Run checks",
    context: { branch: "main" },
    expectedSchema: { type: "object" },
  });
  expect(parsePromptPayload({ brief: "" })).toBeUndefined();
  expect(parsePromptPayload({ brief: "ok", context: "not-an-object" })).toBeUndefined();
  expect(parseSteerPayload({ turnActionId: "act-1", guidance: "Focus on unit tests" })).toEqual({
    turnActionId: "act-1",
    guidance: "Focus on unit tests",
  });
  expect(parseSteerPayload({ turnActionId: "", guidance: "hi" })).toBeUndefined();
  expect(parseSteerPayload({ turnActionId: "act-1", guidance: "" })).toBeUndefined();
  expect(parseCancelTurnPayload({ turnActionId: "act-1", reason: "superseded" })).toEqual({
    turnActionId: "act-1",
    reason: "superseded",
  });
  expect(parseCancelTurnPayload({ turnActionId: "" })).toBeUndefined();
  expect(parseCancelTurnPayload({ turnActionId: "act-1", reason: INVALID_REASON_NUMBER })).toBeUndefined();
});

test("formatPromptText, boundText, mapTurnOutcome, and parseStructuredResult handle edge cases", () => {
  const formatted = formatPromptText({
    brief: "Inspect diff",
    context: { files: ["a.ts"] },
    expectedSchema: { type: "object", required: ["ok"] },
  });
  expect(formatted).toContain("Inspect diff");
  expect(formatted).toContain('{"files":["a.ts"]}');
  expect(formatted).toContain('{"type":"object","required":["ok"]}');
  expect(boundText("abcdef", SHORT_BOUND)).toBe("abcd");
  expect(boundText("abc", SHORT_BOUND)).toBe("abc");
  expect(mapTurnOutcome("succeeded", false)).toBe("completed");
  expect(mapTurnOutcome("interrupted", false)).toBe("cancelled");
  expect(mapTurnOutcome("failed", true)).toBe("cancelled");
  expect(mapTurnOutcome("failed", false)).toBe("failed");
  expect(parseStructuredResult('{"passed":true,"count":3}', { type: "object" })).toEqual({
    passed: true,
    count: 3,
  });
  expect(parseStructuredResult("plain text reply", { type: "object" })).toEqual({
    reply: "plain text reply",
  });
  expect(parseStructuredResult(null)).toBeUndefined();
});
