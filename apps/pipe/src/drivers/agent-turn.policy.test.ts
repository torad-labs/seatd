import { expect, test } from "bun:test";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isAdapterCatalog } from "@seatd/protocol/pipe-interfaces-catalog";
import { ACP_CATALOG } from "./acp/rpc-catalog.policy.ts";
import {
  AGENT_TURN_INTERFACE,
  agentTurnCatalogOf,
  boundText,
  classifyAgentTurnAction,
  formatPromptText,
  mapTurnOutcome,
  parseCancelTurnPayload,
  parsePromptPayload,
  parseSteerPayload,
  parseStructuredResult,
} from "./agent-turn.policy.ts";
import { CATALOG, catalogOf } from "./claude-catalog.policy.ts";

const TEXT_LIMIT = 4096;
const INVALID_REASON_NUMBER = 42;

const OUTCOME_SCHEMA = {
  type: "object",
  required: ["passed", "count"],
  properties: {
    passed: { type: "boolean" },
    count: { type: "number" },
    note: { anyOf: [{ type: "string" }, { type: "null" }] },
  },
  additionalProperties: false,
} as const;

function fencedBlock(body: Record<string, unknown>, tag = "json"): string {
  return [`\`\`\`${tag}`, JSON.stringify(body, null, 2), "```"].join("\n");
}

const VALID_STRUCTURED_CASES: readonly [string, Fields][] = [
  [JSON.stringify({ passed: true, count: 3 }), { passed: true, count: 3 }],
  [
    `Suite verified:\n\n${fencedBlock({ passed: true, count: 3, note: null })}\nAll green.`,
    { passed: true, count: 3, note: null },
  ],
  [
    `Snippet:\n\`\`\`ts\nconst count = 3;\n\`\`\`\nVerdict:\n${fencedBlock({ passed: false, count: 1 })}`,
    { passed: false, count: 1 },
  ],
  [fencedBlock({ passed: true, count: 2 }, ""), { passed: true, count: 2 }],
];

const INVALID_STRUCTURED_REPLIES: readonly string[] = [
  "plain text reply",
  "```json\n{broken\n```",
  fencedBlock({ passed: true }),
  fencedBlock({ passed: "yes", count: 3 }),
  fencedBlock({ passed: true, count: 3, extra: 1 }),
];

test("agentTurnCatalogOf advertises seatd/agent-turn@1, and none of the inner adapter's actions but drain", () => {
  const turnActions = ["prompt", "steer", "cancelTurn"];
  for (const [base, actions] of [
    [ACP_CATALOG, [...turnActions, "drain"]],
    [CATALOG, turnActions],
    [catalogOf("codex"), turnActions],
  ] as const) {
    const catalog = agentTurnCatalogOf(base);
    expect(isAdapterCatalog(catalog)).toBe(true);
    expect(catalog.interfaces).toContain(AGENT_TURN_INTERFACE);
    expect(catalog.evidenceKinds).toContain("protocol");
    expect(Object.keys(catalog.actions)).toEqual([...actions]);
    expect(Object.keys(catalog.facts)).toContain("turn.started");
    expect(Object.keys(catalog.facts)).toContain("turn.tool");
    expect(Object.keys(catalog.facts)).toContain("turn.output");
    expect(Object.keys(catalog.facts)).toContain("turn.completed");
    expect(Object.keys(catalog.facts)).toContain("application");
  }
});

test("classifyAgentTurnAction knows the managed turn actions and no other", () => {
  expect(classifyAgentTurnAction("prompt")).toBe("prompt");
  expect(classifyAgentTurnAction("steer")).toBe("steer");
  expect(classifyAgentTurnAction("cancelTurn")).toBe("cancelTurn");
  expect(classifyAgentTurnAction("input")).toBe("unsupported");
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
  expect(boundText("a".repeat(TEXT_LIMIT + 1))).toBe("a".repeat(TEXT_LIMIT));
  expect(boundText("abc")).toBe("abc");
  expect(mapTurnOutcome("succeeded", false)).toBe("completed");
  expect(mapTurnOutcome("interrupted", false)).toBe("cancelled");
  expect(mapTurnOutcome("failed", true)).toBe("cancelled");
  expect(mapTurnOutcome("failed", false)).toBe("failed");
  for (const [replyText, expected] of VALID_STRUCTURED_CASES) {
    expect(parseStructuredResult(replyText, OUTCOME_SCHEMA)).toEqual(expected);
  }
  for (const invalidReply of INVALID_STRUCTURED_REPLIES) {
    expect(parseStructuredResult(invalidReply, OUTCOME_SCHEMA)).toBeUndefined();
  }
  expect(parseStructuredResult("plain text reply")).toEqual({ reply: "plain text reply" });
  expect(parseStructuredResult(null)).toBeUndefined();
});
