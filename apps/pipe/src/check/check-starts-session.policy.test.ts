import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import { type Asked, askedOfDesktop } from "./_check-desktop-scene.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { answerQuestion } from "./check-questions.policy.ts";
import { answeredAgainLines } from "./check-report.policy.ts";
import type { QuestionResult } from "./check-result.types.ts";
import { NOTHING_SENT } from "./check-send.service.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * A session the person asks for in another folder. This protects that a build whose first call Desktop refuses fails
 * its check with Desktop's words, whatever a second call brings; that a card or a second call fails it too; and that
 * an agent that never called the tool passes nothing.
 */

const CHECK: AgentCheck = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "DONE" };
const AT = { sent: 100, called: 1000, asked: 1100, end: 9000 } as const;
const HOOKED: readonly Asked[] = [
  { kind: "hook", id: "t-1" },
  { kind: "call", id: "t-1" },
];

function readCheck(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("the shipped check did not read");
  }
  return check;
}

/** The agent's own record of calling the tool. */
function agentCalled(at: number): Observation {
  const args = wireObject([
    ["ServerName", JSON.stringify("ccd_session")],
    ["ToolName", JSON.stringify("start_session")],
  ]);
  const record = wireObject([
    ["step_index", 2],
    ["tool_calls", [{ name: "call_mcp_tool", args }]],
  ]);
  return { at, source: "transcript", record };
}

function answerOf(after: readonly Observation[]): QuestionResult {
  const sent: Observation = { at: AT.sent, source: "desktopIn", record: { type: "user", uuid: FIRST.uuid } };
  const run = { ...NOTHING_SENT, name: "startsSession", first: FIRST, endAt: AT.end } as const;
  return answerQuestion([sent, ...after], { check: CHECK, run });
}

function askedAnswer(requests: readonly Asked[]): QuestionResult {
  return answerOf([agentCalled(AT.called), ...askedOfDesktop(AT.asked, requests)]);
}

function failedOf(answer: QuestionResult): readonly string[] {
  return answer.measures.filter(({ verdict }) => verdict === "failed").map(({ name }) => name);
}

test("a session started on the first call, under the hook's id and with no card, passes", () => {
  const answer = askedAnswer(HOOKED);

  expect(answer.verdict).toBe("passed");
  expect(answer.measures.map(({ note }) => note)).toEqual([
    "started the session",
    "once",
    "none",
    "the call's own",
  ]);
});

test("a first call made without Desktop's hook fails with Desktop's words, and a second that works does not mend it", () => {
  const skipped = askedAnswer([{ kind: "call", id: "t-1" }]);
  expect(failedOf(skipped)).toEqual(["the first call", "the id Desktop's hook was given for it"]);
  const [line] = answeredAgainLines({ folder: "/kept", questions: [skipped], isJson: false });
  expect(line).toStartWith("FAIL starts-session: the first call: refused: ");
  expect(line).toContain("The app did not get the user's approval for this place");

  const again = askedAnswer([
    { kind: "call", id: "t-0" },
    { kind: "hook", id: "t-1" },
    { kind: "call", id: "t-1" },
  ]);
  expect(failedOf(again)).toEqual([
    "the first call",
    "calls of start_session",
    "the id Desktop's hook was given for it",
  ]);
});

test("a permission card, or a call under another id than the hook's, fails", () => {
  expect(failedOf(askedAnswer([{ kind: "card", id: "t-1" }, ...HOOKED]))).toEqual([
    "permission cards asked for it",
  ]);
  const other = askedAnswer([
    { kind: "hook", id: "t-1" },
    { kind: "call", id: "t-2" },
  ]);
  expect(other.measures.at(-1)?.note).toBe("t-1, where the call came as t-2");
  expect(other.verdict).toBe("failed");
});

test("an agent that never called the tool leaves it unanswered; one whose call never reached Desktop fails it", () => {
  const silent = answerOf([]);
  expect(silent.verdict).toBe("unanswered");
  expect(silent.measures.map(({ note }) => note)).toEqual(["the agent never called start_session"]);

  const held = askedAnswer([{ kind: "hook", id: "t-1" }]);
  expect(held.verdict).toBe("failed");
  expect(held.measures.map(({ note }) => note)).toEqual(["never reached Desktop"]);
});
