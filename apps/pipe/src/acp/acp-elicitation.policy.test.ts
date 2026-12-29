import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { askQuestionToolCardOf, elicitationPlanOf } from "./acp-elicitation.policy.ts";
import {
  formatAskUserQuestionResult,
  parseElicitationBatchAnswer,
} from "./acp-elicitation-answers.policy.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Unit tests for `AskUserQuestion` normalization and answer decoding (`acp-elicitation.policy.ts` and
 * `acp-elicitation-answers.policy.ts`).
 */

const BATCH_CAP = 4;
const THIRD_INDEX = 2;
const FOURTH_INDEX = 3;

const LAYOUT_QUESTION = wireObject([
  ["question", "Which layout leads?"],
  ["options", ["(Recommended) Balanced three-way hero", "Buyer-first landing"]],
  ["is_multi_select", false],
]);

const QUALITIES_QUESTION = wireObject([
  ["question", "Which qualities matter?"],
  ["options", ["Fast, lean, and simple", "Bold, rich, and visual", "Accessible"]],
  ["is_multi_select", true],
]);

const FIVE_QUESTIONS: JsonRecord = {
  questions: [
    LAYOUT_QUESTION,
    QUALITIES_QUESTION,
    { question: "Pick one of five", options: ["One", "Two", "Three", "Four", "Five"] },
    { question: "Which layout leads?", options: ["Yes", "No"] },
    { question: "Pick a number label", options: ["Blue", "1"] },
  ],
};

test("a call of ask_question is drawn as the same card its questions are asked with", () => {
  const raw = { questions: [LAYOUT_QUESTION, QUALITIES_QUESTION] };
  const card = askQuestionToolCardOf(raw);
  const plan = elicitationPlanOf("call_1", raw);

  expect(card?.name).toBe("AskUserQuestion");
  expect(plan?.toolCallId).toBe("call_1");
  expect(plan?.batches).toHaveLength(1);
  expect(card?.input).toEqual(plan?.batches[0]?.cardInput);
});

test("chunks >4 questions, deduplicates question texts, caps options at 4, and parses comma-containing multi-selects and Other write-ins", () => {
  const plan = elicitationPlanOf("call_1", FIVE_QUESTIONS);
  expect(plan?.batches).toHaveLength(2);
  const firstBatch = plan?.batches[0];
  const secondBatch = plan?.batches[1];
  if (firstBatch === undefined || secondBatch === undefined) {
    throw new Error("expected both elicitation batches");
  }
  expect(firstBatch.questions).toHaveLength(BATCH_CAP);
  expect(secondBatch.questions).toHaveLength(1);
  expect(firstBatch.questions[FOURTH_INDEX]?.questionText).toBe("Which layout leads? (2)");
  // The option past the cap is named, so the person can still write it.
  expect(firstBatch.questions[THIRD_INDEX]?.cardQuestion.options).toEqual([
    { label: "One", description: "" },
    { label: "Two", description: "" },
    { label: "Three", description: "" },
    { label: "Four", description: "Or enter in Other: Five" },
  ]);

  const parsed = parseElicitationBatchAnswer(firstBatch, {
    answers: {
      "Which layout leads?": "Balanced three-way hero (Recommended)",
      "Which qualities matter?": "Fast, lean, and simple, Bold, rich, and visual, Custom polish",
      "Pick one of five": "Five",
      "Which layout leads? (2)": "Custom fourth note",
    },
    annotations: {
      "Which layout leads?": { notes: "Keep hero compact" },
    },
  });

  expect(parsed.isComplete).toBe(true);
  expect(parsed.summaries).toEqual([
    {
      question: "Which layout leads?",
      answer: "Balanced three-way hero (Recommended); Keep hero compact",
      said: ["Balanced three-way hero (Recommended)"],
      note: "Keep hero compact",
    },
    {
      question: "Which qualities matter?",
      answer: "Fast, lean, and simple, Bold, rich, and visual, Custom polish",
      said: ["Fast, lean, and simple", "Bold, rich, and visual", "Custom polish"],
      note: undefined,
    },
    { question: "Pick one of five", answer: "Five", said: ["Five"], note: undefined },
    {
      question: "Which layout leads? (2)",
      answer: "Custom fourth note",
      said: ["Custom fourth note"],
      note: undefined,
    },
  ]);
  expect(formatAskUserQuestionResult(parsed.summaries)).toContain("Balanced three-way hero (Recommended)");

  // The visible label "1" is the second choice's, not the first choice's place.
  const last = parseElicitationBatchAnswer(secondBatch, { answers: { "Pick a number label": "1" } });
  expect(last).toEqual({
    isComplete: true,
    summaries: [{ question: "Pick a number label", answer: "1", said: ["1"], note: undefined }],
  });
  expect(parseElicitationBatchAnswer(secondBatch, undefined).isComplete).toBe(false);
});

test("a number typed in Other is what the person says, never the choice at that place", () => {
  const plan = elicitationPlanOf("call_1", {
    questions: [
      { question: "How many retries?", options: ["10", "20", "30"] },
      { question: "Which sizes?", options: ["Small", "Large"], is_multi_select: true },
    ],
  });
  const [batch] = plan?.batches ?? [];
  if (batch === undefined) {
    throw new Error("the questions were not shown");
  }
  const { summaries } = parseElicitationBatchAnswer(batch, {
    answers: { "How many retries?": "3", "Which sizes?": ["Small", "2"] },
  });
  expect(summaries.map(({ said }) => said)).toEqual([["3"], ["Small", "2"]]);
});

test("a question with one option or none is shown with choices that take none, and the questions asked with it stay", () => {
  const solo = { question: "Only one?", options: ["Solo"] };
  const open = { question: "What should it be called?" };
  const plan = elicitationPlanOf("call_1", { questions: [LAYOUT_QUESTION, solo, open] });
  const [batch] = plan?.batches ?? [];
  if (batch === undefined) {
    throw new Error("the questions were not shown");
  }
  expect(batch.questions).toHaveLength(BATCH_CAP - 1);
  expect(batch.questions[1]?.cardQuestion).toMatchObject({
    options: [{ label: "Solo" }, { label: "Skip this question" }],
  });
  expect(batch.questions[2]?.cardQuestion).toMatchObject({
    options: [{ label: "Skip this question" }, { label: "I will answer in the chat" }],
  });

  // Words of the person's own reach `agy` as they are, and a filler picked reads as no choice of `agy`'s.
  const answered = parseElicitationBatchAnswer(batch, {
    answers: {
      "Which layout leads?": "Balanced three-way hero (Recommended)",
      "Only one?": "Skip this question",
      "What should it be called?": "Harbour",
    },
  });
  expect(answered.isComplete).toBe(true);
  expect(answered.summaries.slice(1)).toMatchObject([
    { question: "Only one?", answer: "Skip this question" },
    { question: "What should it be called?", answer: "Harbour" },
  ]);
});

test("only a call that holds no question at all is not shown", () => {
  expect(elicitationPlanOf("call_1", {})).toBeUndefined();
  expect(
    elicitationPlanOf("call_1", { questions: [{ question: " ", options: [] }, "text"] }),
  ).toBeUndefined();
  expect(askQuestionToolCardOf({ questions: [] })).toBeUndefined();
});
