import { expect, test } from "bun:test";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { verifyPlan } from "@seatd/workflow/verify";
import { planOf, running, WAIT } from "./_fixtures.ts";
import { fence, settle } from "./advance.machine.ts";
import { migrate } from "./migration.policy.ts";
import { answerId, answerPrompt, noteAnswer, pendingAnswer } from "./prompt.policy.ts";

test("a refused answer can be corrected; a late refusal cannot reopen its successor", () => {
  const run = running("question");
  const [effect] = run.effects;
  if (effect === undefined) {
    throw new Error("missing worker");
  }
  fence(run, effect.id);
  effect.state = "actuated";
  const request = {
    id: "question",
    prompt: "p",
    native: "wire",
    fact: "opened",
    call: "ask",
    kind: "question",
  } as const;
  effect.proof.prompts.push(request);
  const answer = { actor: { kind: "host" }, at: 1, answer: { answers: {} } } as const;
  answerPrompt(run, request.id, answer);
  const first = answerId(request);
  noteAnswer(effect, first, "accepted");
  expect(() => answerPrompt(run, request.id, answer)).toThrow("not open");
  noteAnswer(effect, first, "refused");
  answerPrompt(run, request.id, { ...answer, answer: { answers: { required: "value" } } });
  const revised = answerId(request);
  expect(revised).not.toBe(first);
  noteAnswer(effect, first, "refused");
  expect(pendingAnswer(effect)?.answer).toEqual({ answers: { required: "value" } });
  noteAnswer(effect, revised, "uncertain");
  expect(pendingAnswer(effect)).toBeUndefined();
  expect(() => answerPrompt(run, request.id, answer)).toThrow("not open");
});

test("a question can be declined instead of answered, and nothing else stands for either", () => {
  const run = running("question");
  const [effect] = run.effects;
  if (effect === undefined) {
    throw new Error("missing worker");
  }
  fence(run, effect.id);
  effect.state = "actuated";
  const request = {
    id: "q",
    prompt: "p",
    native: "w",
    fact: "opened",
    call: "ask",
    kind: "question",
  } as const;
  effect.proof.prompts.push(request);
  const by = { actor: { kind: "host" }, at: 1 } as const;
  expect(() => answerPrompt(run, "q", { ...by, answer: { decision: "allow" } })).toThrow("answers");
  answerPrompt(run, "q", { ...by, answer: { decision: "deny" } });
  expect(pendingAnswer(effect)?.answer).toEqual({ decision: "deny", answers: {} });
});

test("a frozen case cannot import a result outcome outside the new graph", () => {
  const gate = {
    ...WAIT,
    kind: "human",
    role: "reviewer",
    protects: [],
    edges: [{ outcome: "accepted", target: "done" }],
  } as const;
  function choice(outcome: string): WorkflowPlan {
    const code = `await Bun.write(Bun.stdout, JSON.stringify({outcome:${JSON.stringify(outcome)},output:{value:"old"}}));`;
    return planOf({
      work: {
        ...WAIT,
        kind: "decision",
        outcomes: [outcome],
        result: { value: "string" },
        artifact: { code, sha256: Bun.CryptoHasher.hash("sha256", code, "hex") },
        edges: [{ outcome, target: "gate" }],
      },
      gate,
    });
  }
  const plan = choice("accepted");
  const edited = choice("new");
  expect(verifyPlan(plan).ok).toBe(true);
  expect(verifyPlan(edited).ok).toBe(true);
  const run = running("new-outcome", plan);
  const [effect] = run.effects;
  if (effect === undefined) {
    throw new Error("missing worker");
  }
  settle(run, fence(run, effect.id), {
    at: 1,
    result: { outcome: "accepted", output: { value: "old" } },
    evidence: "old",
  });
  expect(() => migrate(run, edited, { at: 2, digest: run.digest })).toThrow("undeclared outcome");
  expect(run.migrations).toEqual([]);
});
