// Recorded work is owned by the caller. Declare its vocabulary, not an
// executable path, credentials or a second copy of the caller's sessions.
export const study = {
  draft: { input: { topic: "string" }, outcomes: { "draft.done": { text: "string" } } },
  "astra.review": {
    input: { draft: "string" },
    outcomes: { "review.done": { hasBlockingFindings: "boolean" } },
  },
  approval: { input: { draft: "string" }, outcomes: { "approval.done": { approved: "boolean" } } },
  lock: { input: { draft: "string" }, outcomes: { "lock.done": {} } },
  measure: { input: { draft: "string" }, outcomes: { "measure.done": { channel: "string" } } },
} as const;

export const closeout = {
  measure: { input: { study: "string" }, outcomes: { "measure.done": { channel: "string" } } },
  wrapup: { input: { study: "string" }, outcomes: { "wrapup.done": { hasQuestions: "boolean" } } },
  brainstorm: { input: { study: "string" }, outcomes: { "brainstorm.done": { ideas: "string" } } },
  answer: { input: { study: "string" }, outcomes: { "answer.done": { answers: "string" } } },
  draft: { input: { ideas: "string", answers: "string" }, outcomes: { "draft.done": {} } },
} as const;
