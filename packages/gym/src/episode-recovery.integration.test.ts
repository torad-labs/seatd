import { expect, test } from "bun:test";
import { evalExpr } from "@seatd/program/expr-eval";
import { advanceMonitors, initialMonitors, uncertifiedMonitors } from "@seatd/program/monitor";
import type { Fields } from "@seatd/program/program";
import { compileProgram, verifyReactions } from "@seatd/program/reactions";
import { recoveryTrial } from "./_episode-recovery.ts";
import { hosted, transition, verified } from "./_exercise.ts";

const ready = { epoch: "session", observationVersion: "zero", goalAlreadyMet: false };
const first: Fields = { epoch: ready.epoch, observationVersion: "one", terminal: false, answer: false };
const last: Fields = { ...first, observationVersion: "two", terminal: true, answer: true };
const full = 6;
const short: number = full - 1;

function run(
  form: "world" | "array" | "program",
  path: "rejection" | "service",
): {
  trial: ReturnType<typeof recoveryTrial>;
  sent: string[];
  versions: unknown[];
  state: Fields;
  limit: number | undefined;
  emissions: unknown[];
  prefix: string;
} {
  const emissions: unknown[] = [];
  const allowance: { participantLimit?: number; requests?: number } = {};
  if (form === "program") {
    allowance.participantLimit = short;
  } else {
    allowance.requests = full;
  }
  const trial = recoveryTrial({ form, path, ...allowance });
  const plan = compileProgram(hosted(trial));
  const restored = verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective);
  let prefix = "trial.";
  if (form === "world") {
    prefix = "";
  }
  const events: [string, Fields][] = [
    [`${prefix}Candidate`, { subject: "sample" }],
    ["ready", ready],
  ];
  if (path === "rejection") {
    events.push(["rejected", {}]);
  } else {
    events.push(["planned", { again: true }]);
  }
  events.push(["planned", { again: false }], ["step", first], ["step", last]);
  const sent: string[] = [];
  const versions: unknown[] = [];
  let state = trial.initial;
  for (const [when, event] of events) {
    const next = transition(trial, state, when, event);
    ({ state } = next);
    const { intent } = next;
    if (intent.kind === "request") {
      sent.push(intent.action);
      if (intent.action === "fixture.apply" && intent.payload?.observationVersion) {
        versions.push(evalExpr(intent.payload.observationVersion, { state, event }));
      }
    } else {
      emissions.push(intent);
    }
  }
  const finding = { answer: true };
  const grade = transition(trial, state, `${prefix}Finding`, finding);
  if (grade.intent.kind !== "request") {
    throw new Error("Missing independent grade");
  }
  sent.push(grade.intent.action);
  return { trial, sent, versions, state, limit: restored.objective.contract?.limit, emissions, prefix };
}

for (const path of ["rejection", "service"] as const) {
  for (const form of ["world", "array", "program"] as const) {
    test(`${form} budgets a ${path} retry, both successful turns and the grade`, () => {
      const { trial, sent, versions, state, limit, emissions, prefix } = run(form, path);
      expect(emissions).toMatchObject([{ kind: "emit", port: `${prefix}Finding` }]);
      expect(sent.at(-1)).toBe("judge.grade");
      expect(sent).toHaveLength(full);
      expect(limit).toBe(sent.length);
      const expected = { rejection: ["zero", "zero", "one"], service: ["zero", "one"] };
      expect(versions).toEqual(expected[path]);
      const finding = { answer: true };
      const { specs } = trial;
      const opened = advanceMonitors(specs, initialMonitors(specs), { event: trial.open.name, payload: {} });
      const checking = advanceMonitors(specs, opened, { event: `${prefix}Finding`, payload: finding });
      expect(uncertifiedMonitors(specs, checking)).not.toEqual([]);
      const payload = { reward: 1, cleaned: true, evidence: "signed", end: "terminated" };
      const graded = advanceMonitors(specs, checking, { event: verified.name, payload });
      expect(uncertifiedMonitors(specs, graded)).toEqual([]);
      expect(transition(trial, state, verified.name, payload).intent).toMatchObject({
        port: trial.graded.name,
      });
    });
    test(`${form} rejects unbounded or undersized ${path} recovery`, () => {
      expect(() => recoveryTrial({ form, path })).toThrow("limits.requests");
      expect(() => recoveryTrial({ form, path, requests: short })).toThrow("limit");
    });
  }
}

test("the smaller ceiling wins and a larger explicit retry allowance is not clipped", () => {
  const options = { form: "program", path: "rejection" } as const;
  expect(recoveryTrial({ ...options, participantLimit: full, requests: full }).limit).toBe(full);
  expect(recoveryTrial({ ...options, participantLimit: full, requests: full + 2 }).limit).toBe(full + 1);
  expect(recoveryTrial({ ...options, participantLimit: full + 1 }).limit).toBe(full + 2);
  expect(() => recoveryTrial({ ...options, participantLimit: short - 1, requests: full })).toThrow("limit");
});

test("a terminal rejection needs no retry allowance and cannot masquerade as a grade", () => {
  const trial = recoveryTrial({ form: "world", path: "stop" });
  const normal = 4;
  expect(trial.limit).toBe(normal);
  expect(transition(trial, trial.initial, "rejected", {}).intent).toMatchObject({
    port: trial.incomplete.name,
  });
});

test("an invalid total allowance cannot enter an episode", () => {
  const aboveMaximum = 257;
  const fractional = 6.5;
  for (const requests of [0, fractional, aboveMaximum]) {
    expect(() => recoveryTrial({ form: "world", path: "rejection", requests })).toThrow("limits.requests");
  }
});

test("a rejected apply can reenter the planning cycle through a different service", () => {
  const options = { form: "array", path: "shared" } as const;
  const required = 8;
  expect(() => recoveryTrial({ ...options, requests: required - 1 })).toThrow("limit");
  const trial = recoveryTrial({ ...options, requests: required });
  expect(compileProgram(hosted(trial)).objective.contract?.limit).toBe(required);
});
