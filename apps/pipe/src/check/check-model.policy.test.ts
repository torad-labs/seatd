import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { nextPick } from "./check-model.policy.ts";
import type { QuestionResult } from "./check-result.types.ts";
import { runScenarios } from "./check-run.service.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * Which model a run changes to. This protects that it is always one the session offered Desktop and not the one in
 * force, so that a change changes something; that a refused change does not count as made; and that nothing is sent where
 * there is none to pick: the questions do not apply to an agent with one model, and fail for an empty list.
 */

const ONE = "claude-antigravity--gem-4-carbon";
/** A model that takes no effort: it runs its steps on others. */
const CONDUCTOR = "claude-antigravity--gem-conductor";
const OTHER = "claude-antigravity--gem-5-xenon";

const CHECK: AgentCheck = {
  ...readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity),
  launch: ["--agy", `--model=${ONE}`, "--effort=high"],
};

function readCheck(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("the shipped check did not read");
  }
  return check;
}

function offering(models: readonly string[]): Observation {
  return listing(models.map((value) => ({ value, supportedEffortLevels: ["high", "low"] })));
}

/** The answer that opens the session, with the models it lists. */
function listing(models: readonly JsonRecord[]): Observation {
  const record = { type: "control_response", response: { subtype: "success", response: { models } } };
  return { at: 0, source: "desktopOut", record };
}

/** Desktop's change to `model`, answered as `subtype`. */
function changed(
  at: number,
  input: { readonly model: string; readonly subtype: string },
): readonly Observation[] {
  const id = ["request_id", `r-${at}`] as const;
  const request: JsonRecord = { subtype: "set_model", model: input.model };
  const answer = wireObject([["subtype", input.subtype], id]);
  return [
    { at, source: "desktopIn", record: wireObject([["type", "control_request"], id, ["request", request]]) },
    { at, source: "desktopOut", record: { type: "control_response", response: answer } },
  ];
}

test("a change goes to a model offered that is not in force, and back once that one is", () => {
  const input = { check: CHECK, isEffortToo: false };
  const opened = [offering([ONE, OTHER])];

  expect(nextPick(opened, input)).toEqual({ model: OTHER, effort: undefined });
  const taken = [...opened, ...changed(1, { model: OTHER, subtype: "success" })];
  expect(nextPick(taken, input)).toEqual({ model: ONE, effort: undefined });
  const refused = [...opened, ...changed(1, { model: OTHER, subtype: "error" })];
  expect(nextPick(refused, input)).toEqual({ model: OTHER, effort: undefined });
});

test("a model that takes no effort is passed over: the transcript names the model it runs on, not it", () => {
  const list = [
    { value: CONDUCTOR, supportedEffortLevels: [] },
    { value: OTHER, supportedEffortLevels: ["high"] },
  ];

  expect(nextPick([listing(list)], { check: CHECK, isEffortToo: false })?.model).toBe(OTHER);
});

test("an effort asked for with the model is another than the one in force", () => {
  const pick = nextPick([offering([ONE, OTHER])], { check: CHECK, isEffortToo: true });

  expect(pick).toEqual({ model: OTHER, effort: "low" });
});

/** Plays two of the questions over a session that offers `models` and runs no agent, and says what it was sent. */
async function askedOf(
  models: readonly JsonRecord[],
): Promise<{ readonly questions: readonly QuestionResult[]; readonly sent: readonly Observation[] }> {
  const timeline: Observation[] = [listing(models)];
  const session = {
    timeline: (): readonly Observation[] => timeline,
    write: (record: JsonRecord): void => {
      timeline.push({ at: 1, source: "desktopIn", record });
    },
    watch: (): (() => void) => (): void => undefined,
    now: (): number => 1,
    endAgent: (): "sent" => "sent",
    look: (): Promise<void> => Promise.resolve(),
    decide: (): void => undefined,
    conversation: (): string => "c-1",
  };
  const { questions } = await runScenarios(session, {
    check: CHECK,
    names: ["changeMidTurn", "changeBackground"],
    runId: "sc-1",
    newId: () => "id",
  });
  return { questions, sent: timeline.filter(({ record }) => record.type === "user") };
}

test("an agent that offers the model in force alone is asked nothing, and its questions do not apply", async () => {
  const { questions, sent } = await askedOf([{ value: ONE, supportedEffortLevels: ["high"] }]);

  expect(questions.map(({ verdict }) => verdict)).toEqual(["notApplicable", "notApplicable"]);
  expect(questions[0]?.measures[0]?.note).toBe("agy offers no other model that takes an effort");
  expect(sent).toEqual([]);
});

test("the model in force beside models that take no effort leaves none to change to", async () => {
  const { questions, sent } = await askedOf([{ value: CONDUCTOR }, { value: ONE }]);

  expect(questions.map(({ verdict }) => verdict)).toEqual(["notApplicable", "notApplicable"]);
  expect(sent).toEqual([]);
});

test("a list with nothing to pick that lacks the model in force fails the questions", async () => {
  const { questions } = await askedOf([{ value: CONDUCTOR }]);

  expect(questions.map(({ verdict }) => verdict)).toEqual(["failed", "failed"]);
});

test("an empty list of models fails the questions: the person has nothing to pick", async () => {
  const { questions, sent } = await askedOf([]);

  expect(questions.map(({ verdict }) => verdict)).toEqual(["failed", "failed"]);
  expect(questions[0]?.measures.at(-1)?.note).toBe(
    "Desktop is offered no other model that takes an effort: its list is []",
  );
  expect(sent).toEqual([]);
});
