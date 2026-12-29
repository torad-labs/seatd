import { expect, test } from "bun:test";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { desktopResult } from "./_check-interaction-witness.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck, ScenarioName } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import type { QuestionResult } from "./check-result.types.ts";
import { runScenarios } from "./check-run.service.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * How a run comes to rest between its scenarios. This protects that a turn which never ends, or ends only because the
 * check stopped it, counts against the scenario it is in, the last one included, and that the result of the turn before
 * is not taken for its end, though both have the same time. And that a turn which ended is waited on no longer, and an
 * agent out of quota is asked nothing more.
 */

const NOW = 1;
const SHORT_MS = 20;
const LONG_MS = 3000;
/** What the two scenarios send between them: `parallelCommands` one message, `replyEndsTurn` two. */
const MESSAGES = 3;

function readCheck(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("the shipped check did not read");
  }
  return check;
}

function shortCheck(scenarioMs: number): AgentCheck {
  const check = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
  const times = { ...check.times, scenarioMs, stopMs: SHORT_MS, quietMs: 1 };
  return { ...check, backgroundMs: 0, times, bounds: { ...check.bounds, turnEndMs: SHORT_MS } };
}

interface Played {
  readonly questions: readonly QuestionResult[];
  /** How many messages the agent was sent. */
  readonly messages: number;
}

/** How the stand-in agent differs from one that answers. */
interface Agent {
  /** The turn of the last message ends once the check presses Stop, and not before. */
  readonly isEndedByStop?: boolean;
  /** The words of the error that ends every turn, with no reply in it. */
  readonly refusal?: string;
  readonly names?: readonly ScenarioName[];
  readonly scenarioMs?: number;
}

/** Runs two scenarios over an agent that replies to every message, and ends every turn but the last message's. */
async function playedOver(input: Agent): Promise<Played> {
  const timeline: Observation[] = [];
  let messages = 0;
  const session = {
    timeline: (): readonly Observation[] => timeline,
    write: (record: JsonRecord): void => {
      timeline.push({ at: NOW, source: "desktopIn", record });
      if (record.type === "user") {
        messages += 1;
        const uuid = stringField(record, "uuid") ?? "";
        if (input.refusal !== undefined) {
          timeline.push(desktopResult(NOW, { uuid, isError: true, said: input.refusal }));
          return;
        }
        const content = [{ type: "text", text: "DONE PONG" }];
        timeline.push({ at: NOW, source: "desktopOut", record: { type: "assistant", message: { content } } });
        if (messages < MESSAGES) {
          timeline.push(desktopResult(NOW, { uuid }));
        }
      }
      if (input.isEndedByStop === true && JSON.stringify(record).includes("interrupt")) {
        timeline.push({ at: NOW, source: "desktopOut", record: wireObject([["type", "result"]]) });
      }
    },
    watch: (): (() => void) => (): void => undefined,
    now: (): number => NOW,
    endAgent: (): "sent" => "sent",
    look: (): Promise<void> => Promise.resolve(),
    decide: (): void => undefined,
    conversation: (): string => "c-1",
  };
  let ids = 0;
  const { questions } = await runScenarios(session, {
    check: shortCheck(input.scenarioMs ?? SHORT_MS),
    names: input.names ?? ["parallelCommands", "replyEndsTurn"],
    runId: "sc-1",
    newId: (): string => {
      ids += 1;
      return `id-${ids}`;
    },
  });
  return { questions, messages };
}

function sessionNotes(question: QuestionResult | undefined): readonly (string | undefined)[] {
  return (question?.measures ?? []).filter(({ name }) => name === "the session").map(({ note }) => note);
}

test("a last turn that never ends fails its own scenario, and no other", async () => {
  const {
    questions: [before, last],
  } = await playedOver({});

  expect(sessionNotes(before)).toEqual([]);
  expect(sessionNotes(last)).toEqual(["the agent's turn in replyEndsTurn did not end, even after Stop"]);
  expect(last?.verdict).toBe("failed");
});

test("a turn that ended only once the check stopped it does not pass", async () => {
  const {
    questions: [, last],
  } = await playedOver({ isEndedByStop: true });

  expect(last?.measures.find(({ name }) => name === "the session")).toMatchObject({
    verdict: "unanswered",
    note: "the agent's turn in replyEndsTurn ended only once the check stopped it",
  });
});

test("an agent out of quota is asked nothing more, and every question left says so in its words", async () => {
  const refusal = "agy refused: Individual quota reached. Resets in 30m16s.";
  const { questions, messages } = await playedOver({ refusal });

  expect(messages).toBe(1);
  expect(questions.map(({ verdict }) => verdict)).toEqual(["unanswered", "unanswered"]);
  for (const { measures } of questions) {
    expect(measures.map(({ note }) => note)).toEqual([`agy is out of quota: "${refusal}"`]);
  }
});

test("a first turn that ended in an error is waited on no longer, and the error is said", async () => {
  const names = ["parallelCommands", "midTurnForeground", "sendNow", "exitHolding"] as const;
  for (const name of names) {
    const started = performance.now();
    const { questions } = await playedOver({ refusal: "agy exited", names: [name], scenarioMs: LONG_MS });

    expect(performance.now() - started, name).toBeLessThan(LONG_MS);
    expect(JSON.stringify(questions), name).toContain("its turn ended in an error");
  }
});
