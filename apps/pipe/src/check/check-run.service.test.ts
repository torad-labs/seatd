import { expect, test } from "bun:test";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { desktopResult } from "./_check-interaction-witness.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import type { QuestionResult } from "./check-result.types.ts";
import { runScenarios } from "./check-run.service.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * How a run comes to rest between its scenarios. This protects that a turn which never ends, or ends only because the
 * check stopped it, counts against the scenario it is in, the last one included, and that the result of the turn before
 * is not taken for its end, though both have the same time.
 */

const NOW = 1;
const SHORT_MS = 20;
/** What the two scenarios send between them: `parallelCommands` one message, `replyEndsTurn` two. */
const MESSAGES = 3;

function readCheck(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("the shipped check did not read");
  }
  return check;
}

function shortCheck(): AgentCheck {
  const check = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
  const times = { ...check.times, scenarioMs: SHORT_MS, stopMs: SHORT_MS, quietMs: 1 };
  return { ...check, backgroundMs: 0, times, bounds: { ...check.bounds, turnEndMs: SHORT_MS } };
}

/** Runs two scenarios over an agent that replies to every message, and ends every turn but the last message's. */
async function lastTurnHeld(input: { readonly isEndedByStop: boolean }): Promise<readonly QuestionResult[]> {
  const timeline: Observation[] = [];
  let messages = 0;
  const session = {
    timeline: (): readonly Observation[] => timeline,
    write: (record: JsonRecord): void => {
      timeline.push({ at: NOW, source: "desktopIn", record });
      if (record.type === "user") {
        messages += 1;
        const content = [{ type: "text", text: "DONE PONG" }];
        timeline.push({ at: NOW, source: "desktopOut", record: { type: "assistant", message: { content } } });
        if (messages < MESSAGES) {
          timeline.push(desktopResult(NOW, { uuid: stringField(record, "uuid") ?? "" }));
        }
      }
      if (input.isEndedByStop && JSON.stringify(record).includes("interrupt")) {
        timeline.push({ at: NOW, source: "desktopOut", record: wireObject([["type", "result"]]) });
      }
    },
    watch: (): (() => void) => (): void => undefined,
    now: (): number => NOW,
    endAgent: (): "sent" => "sent",
    look: (): Promise<void> => Promise.resolve(),
    conversation: (): string => "c-1",
  };
  let ids = 0;
  const { questions } = await runScenarios(session, {
    check: shortCheck(),
    names: ["parallelCommands", "replyEndsTurn"],
    runId: "sc-1",
    newId: (): string => {
      ids += 1;
      return `id-${ids}`;
    },
  });
  return questions;
}

function sessionNotes(question: QuestionResult | undefined): readonly (string | undefined)[] {
  return (question?.measures ?? []).filter(({ name }) => name === "the session").map(({ note }) => note);
}

test("a last turn that never ends fails its own scenario, and no other", async () => {
  const [before, last] = await lastTurnHeld({ isEndedByStop: false });

  expect(sessionNotes(before)).toEqual([]);
  expect(sessionNotes(last)).toEqual(["the agent's turn in replyEndsTurn did not end, even after Stop"]);
  expect(last?.verdict).toBe("failed");
});

test("a turn that ended only once the check stopped it does not pass", async () => {
  const [, last] = await lastTurnHeld({ isEndedByStop: true });

  expect(last?.measures.find(({ name }) => name === "the session")).toMatchObject({
    verdict: "unanswered",
    note: "the agent's turn in replyEndsTurn ended only once the check stopped it",
  });
});
