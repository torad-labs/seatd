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
const FOURTH_INDEX = 3;

const Q1_SCHEMA = {
  type: "string",
  title: "Which layout leads?",
  oneOf: [
    { const: "1", title: "(Recommended) Balanced three-way hero" },
    { const: "2", title: "Buyer-first landing" },
  ],
} as const;

const Q2_SCHEMA = {
  type: "array",
  title: "Which qualities matter?",
  items: {
    type: "string",
    anyOf: [
      { const: "1", title: "Fast, lean, and simple" },
      { const: "2", title: "Bold, rich, and visual" },
      { const: "3", title: "Accessible" },
    ],
  },
} as const;

const FIVE_QUESTIONS_SCHEMA = wireObject([
  ["mode", "form"],
  ["toolCallId", "call_ask_5"],
  [
    "requestedSchema",
    wireObject([
      ["type", "object"],
      [
        "properties",
        wireObject([
          ["q1", Q1_SCHEMA],
          ["q1_other", { type: "string", title: "Other" }],
          ["q2", Q2_SCHEMA],
          ["q2_other", { type: "string", title: "Other" }],
          [
            "q3",
            {
              type: "string",
              title: "Pick one of five",
              oneOf: [
                { const: "1", title: "One" },
                { const: "2", title: "Two" },
                { const: "3", title: "Three" },
                { const: "4", title: "Four" },
                { const: "5", title: "Five" },
              ],
            },
          ],
          [
            "q4",
            {
              type: "string",
              title: "Which layout leads?",
              oneOf: [
                { const: "1", title: "Yes" },
                { const: "2", title: "No" },
              ],
            },
          ],
          [
            "q5",
            {
              type: "string",
              title: "Fifth question?",
              oneOf: [
                { const: "1", title: "Ship" },
                { const: "2", title: "Hold" },
              ],
            },
          ],
        ]),
      ],
    ]),
  ],
]);

test("normalizes ask_question rawInput and elicitation/create schema into identical AskUserQuestion cards", () => {
  const card = askQuestionToolCardOf({
    questions: [
      wireObject([
        ["question", "Which layout leads?"],
        ["options", ["(Recommended) Balanced three-way hero", "Buyer-first landing"]],
        ["is_multi_select", false],
      ]),
      wireObject([
        ["question", "Which qualities matter?"],
        ["options", ["Fast, lean, and simple", "Bold, rich, and visual", "Accessible"]],
        ["is_multi_select", true],
      ]),
    ],
  });
  const plan = elicitationPlanOf(
    wireObject([
      ["mode", "form"],
      ["toolCallId", "call_1"],
      [
        "requestedSchema",
        wireObject([
          ["type", "object"],
          [
            "properties",
            wireObject([
              ["q1", Q1_SCHEMA],
              ["q2", Q2_SCHEMA],
            ]),
          ],
        ]),
      ],
    ]),
    () => "fallback",
  );

  expect(card?.name).toBe("AskUserQuestion");
  expect(plan?.batches).toHaveLength(1);
  expect(card?.input).toEqual(plan?.batches[0]?.cardInput);
});

test("chunks >4 questions, deduplicates question texts, caps options at 4, and parses comma-containing multi-selects and Other write-ins", () => {
  const plan = elicitationPlanOf(FIVE_QUESTIONS_SCHEMA, () => "fallback");
  expect(plan?.batches).toHaveLength(2);
  const firstBatch = plan?.batches[0];
  const secondBatch = plan?.batches[1];
  if (firstBatch === undefined) {
    throw new Error("Expected first batch");
  }
  expect(firstBatch.questions).toHaveLength(BATCH_CAP);
  expect(secondBatch?.questions).toHaveLength(1);
  expect(firstBatch.questions[FOURTH_INDEX]?.questionText).toBe("Which layout leads? (2)");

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

  expect<JsonRecord>(parsed.content).toEqual(
    wireObject([
      ["q1", "1"],
      ["q1_other", "Keep hero compact"],
      ["q2", ["1", "2"]],
      ["q2_other", "Custom polish"],
      ["q3", "5"],
      ["q4_other", "Custom fourth note"],
    ]),
  );
  expect(formatAskUserQuestionResult(parsed.summaries)).toContain("Balanced three-way hero (Recommended)");
});

test("rejects questions with fewer than 2 options and mixed free-text schemas", () => {
  expect(
    askQuestionToolCardOf({
      questions: [{ question: "Only one?", options: ["Solo"] }],
    }),
  ).toBeUndefined();

  expect(
    elicitationPlanOf(
      wireObject([
        ["mode", "form"],
        [
          "requestedSchema",
          wireObject([
            ["type", "object"],
            [
              "properties",
              wireObject([
                ["q1", Q1_SCHEMA],
                ["reason", { type: "string", title: "Required free-text reason" }],
              ]),
            ],
          ]),
        ],
      ]),
      () => "fallback",
    ),
  ).toBeUndefined();
});

test("prioritizes visible labels over internal const ids and rejects empty updatedInput", () => {
  const numericPlan = elicitationPlanOf(
    wireObject([
      ["mode", "form"],
      [
        "requestedSchema",
        wireObject([
          ["type", "object"],
          [
            "properties",
            wireObject([
              [
                "q1",
                {
                  type: "string",
                  title: "Pick a number label",
                  oneOf: [
                    { const: "1", title: "Blue" },
                    { const: "2", title: "1" },
                  ],
                },
              ],
            ]),
          ],
        ]),
      ],
    ]),
    () => "fallback",
  );
  const firstNumericBatch = numericPlan?.batches[0];
  if (firstNumericBatch === undefined) {
    throw new Error("Expected numeric batch");
  }
  const numericAnswer = parseElicitationBatchAnswer(firstNumericBatch, {
    answers: { "Pick a number label": "1" },
  });
  expect(numericAnswer.isComplete).toBe(true);
  expect<JsonRecord>(numericAnswer.content).toEqual({ q1: "2" });
  expect(parseElicitationBatchAnswer(firstNumericBatch, undefined).isComplete).toBe(false);
});
