import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { nextPick } from "./check-model.policy.ts";
import { runScenarios } from "./check-run.service.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * Which model a run changes to. This protects that it is always one the session offered Desktop and not the one in
 * force, so that a change changes something; that a refused change does not count as made; and that an agent with one
 * model is reported as one the question does not apply to, with nothing sent, never as passed.
 */

const ONE = "claude-antigravity--gem-4-carbon";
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
  const listed = models.map((value) => ({ value, supportedEffortLevels: ["high", "low"] }));
  const record = {
    type: "control_response",
    response: { subtype: "success", response: { models: listed } },
  };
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

test("an effort asked for with the model is another than the one in force", () => {
  const pick = nextPick([offering([ONE, OTHER])], { check: CHECK, isEffortToo: true });

  expect(pick).toEqual({ model: OTHER, effort: "low" });
});

test("an agent that offers one model is asked nothing, and its questions do not apply", async () => {
  const timeline: Observation[] = [offering([ONE])];
  const session = {
    timeline: () => timeline,
    write: (record: JsonRecord): void => {
      timeline.push({ at: 1, source: "desktopIn", record });
    },
    watch: () => (): void => undefined,
    now: () => 1,
    endAgent: () => "sent",
    look: () => Promise.resolve(),
    conversation: () => "c-1",
  };

  const { questions } = await runScenarios(session, {
    check: CHECK,
    names: ["changeMidTurn", "changeBackground"],
    runId: "sc-1",
    newId: () => "id",
  });

  expect(questions.map(({ verdict }) => verdict)).toEqual(["notApplicable", "notApplicable"]);
  expect(questions[0]?.measures[0]?.note).toBe("agy offers no other model to change to");
  expect(timeline.filter(({ record }) => record.type === "user")).toEqual([]);
});
