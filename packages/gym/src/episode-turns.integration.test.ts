import { expect, test } from "bun:test";
import { advanceMonitors, initialMonitors, uncertifiedMonitors } from "@seatd/program/monitor";
import { compileProgram, verifyReactions } from "@seatd/program/reactions";
import { hosted, transition, verified } from "./_exercise.ts";
import { turnsTrial } from "./_turns.ts";

const ready = { epoch: "world", observationVersion: "0", goalAlreadyMet: false };
const first = { epoch: "world", observationVersion: "1", terminal: false };
const last = { epoch: "world", observationVersion: "2", terminal: true };
const failure = { kind: "emit", port: "play.incomplete" };

test("participant episodes require a fresh, unsolved baseline and enforce the last turn by default", () => {
  const trial = turnsTrial();
  expect(transition(trial, trial.initial, "ready", { ...ready, goalAlreadyMet: true }).intent).toMatchObject(
    failure,
  );
  const start = transition(trial, trial.initial, "ready", ready);
  expect(start.intent).toMatchObject({ action: "support.plan" });
  expect(transition(trial, start.state, "step", { ...first, epoch: "foreign" }).intent).toMatchObject(
    failure,
  );
  const next = transition(trial, start.state, "step", first);
  expect(next.intent).toMatchObject({ action: "support.plan" });
  expect(transition(trial, next.state, "step", first).intent).toMatchObject(failure);
  expect(transition(trial, next.state, "step", { ...last, terminal: false }).intent).toMatchObject(failure);
  const end = transition(trial, next.state, "step", last);
  expect(end.intent).toMatchObject({ action: "support.summarize" });
  expect(transition(trial, end.state, "planned", {}).intent).toMatchObject(failure);
});

test("one request remains for grading after the terminal summary", () => {
  const trial = turnsTrial({ kind: "exercise", mode: "interactive" });
  const plan = compileProgram(hosted(trial));
  const restored = verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective);
  const expected = [
    "fixture.reset",
    "support.plan",
    "fixture.apply",
    "support.plan",
    "fixture.apply",
    "support.summarize",
    "judge.grade",
  ];
  const responses = [
    ["play.Candidate", { subject: "sample" }],
    ["ready", ready],
    ["planned", {}],
    ["step", first],
    ["planned", {}],
    ["step", last],
    ["summary", { answer: true }],
    ["play.Finding", { answer: true }],
  ] as const;
  let state = trial.initial;
  const sent: string[] = [];
  const emitted: unknown[] = [];
  for (const [event, fields] of responses) {
    const { state: updated, intent } = transition(trial, state, event, fields);
    state = updated;
    if (intent.kind === "request") {
      sent.push(intent.action);
    } else {
      emitted.push(intent);
    }
  }
  expect(emitted).toMatchObject([{ kind: "emit", port: "play.Finding" }]);
  expect(sent).toEqual(expected);
  expect(restored.objective.contract?.limit).toBeGreaterThanOrEqual(sent.length);
  const { specs } = trial;
  const opened = advanceMonitors(specs, initialMonitors(specs), { event: trial.open.name, payload: {} });
  const checking = advanceMonitors(specs, opened, { event: "play.Finding", payload: { answer: true } });
  expect(uncertifiedMonitors(specs, checking)).not.toEqual([]);
  const payload = { cleaned: true, reward: 1, end: "terminated", evidence: "record" };
  const complete = advanceMonitors(specs, checking, { event: verified.name, payload });
  expect(uncertifiedMonitors(specs, complete)).toEqual([]);
  expect(transition(trial, state, verified.name, payload).intent).toMatchObject({ port: trial.graded.name });
});

test("participant reductions on both world outcomes share the pre-cut snapshot without owning the fence", () => {
  const trial = turnsTrial({ mode: "interactive", hasState: true });
  const plan = compileProgram(hosted(trial));
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  expect(trial.initial).toMatchObject({ "play.epoch": "participant", "play.turns": 10, "play.valid": false });
  const start = transition(trial, trial.initial, "ready", ready);
  expect(start.state).toMatchObject({ "play.epoch": "world", "play.valid": true });
  const next = transition(trial, start.state, "step", first);
  expect(next.state).toMatchObject({ "play.turns": 11, "play.valid": false });
  expect(transition(trial, next.state, "planned", {}).intent).toMatchObject({ action: "fixture.apply" });
  expect(transition(trial, next.state, "step", first).intent).toMatchObject(failure);
  const end = transition(trial, next.state, "step", last);
  expect(end.state).toMatchObject({ "play.turns": 12, "play.valid": true });
  expect(end.intent).toMatchObject({ action: "support.summarize" });
});

test("the declared participant ceiling must fit a complete run and the host grade", () => {
  const participantRequests = 6;
  expect(turnsTrial({ mode: "interactive", limit: participantRequests }).limit).toBe(participantRequests + 1);
  expect(() => turnsTrial({ mode: "interactive", limit: participantRequests - 1 })).toThrow("limit");
  const resetSummaryAndGrade = 3;
  const longTrial = 31;
  for (const turns of [longTrial, longTrial - 1]) {
    expect(turnsTrial({ mode: "interactive", turns }).limit).toBe(turns * 2 + resetSummaryAndGrade);
  }
});

test("two auxiliary requests per turn leave room for the independent grade", () => {
  const turns = 24;
  const perTurn = 3;
  const requests = 2 + turns * perTurn;
  const options = { turns, hasTwoServices: true };
  const plan = compileProgram(hosted(turnsTrial({ ...options, limit: requests - 1 })));
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective).objective.contract?.limit).toBe(
    requests,
  );
  expect(() => turnsTrial({ ...options, limit: requests - 2 })).toThrow("limit");
});

test("a one-turn replan keeps the participant request allowance and reserves the host grade", () => {
  const options = { turns: 1, shouldReplan: true };
  expect(() => turnsTrial(options)).toThrow("participant limit");
  const participantRequests = 4;
  const trial = turnsTrial({ ...options, limit: participantRequests });
  const plan = compileProgram(hosted(trial));
  const restored = verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective);
  const reset = transition(trial, trial.initial, "play.Candidate", { subject: "sample" });
  const start = transition(trial, reset.state, "ready", ready);
  const again = transition(trial, start.state, "planned", {});
  const move = transition(trial, again.state, "planned", {});
  const end = transition(trial, move.state, "step", last);
  const grade = transition(trial, end.state, "play.Finding", { answer: true });
  expect([reset.intent, start.intent, again.intent, move.intent, end.intent, grade.intent]).toMatchObject([
    { action: "fixture.reset" },
    { action: "support.plan" },
    { action: "support.plan" },
    { action: "fixture.apply" },
    { kind: "emit", port: "play.Finding" },
    { action: "judge.grade" },
  ]);
  expect(restored.objective.contract?.limit).toBe(participantRequests + 1);
});
