import type { Fields } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import type { LessonPlan } from "./gym.types.ts";

const REVIEW_AUDIT_INPUT_SHAPE = {
  triggerEvent: "string",
  triesPath: "string",
  logsPath: "string",
  dataPath: "string",
  mlflowUri: "string",
  historyPath: "string",
  contextSummary: "string",
  cwd: "string",
  sealedPaths: {
    kind: "union",
    variants: ["string", { kind: "array", element: "string" }],
  },
  readOnlyFrom: {
    kind: "union",
    variants: ["string", { kind: "array", element: "string" }],
  },
} as const;

const REVIEW_COMPLETED_SHAPE = {
  status: "string",
  evidence: "string",
  cause: "string",
  strongestOtherCause: "string",
  proposedChange: "string",
  predictedResult: "string",
  verdict: "string",
  isNoChange: "boolean",
} as const;

const REVIEW_SKIPPED_SHAPE = {
  status: "string",
  reason: "string",
  detail: "string",
} as const;

const REVIEW_SETTLED_SHAPE = {
  reviewStatus: "string",
  proposedChange: "string",
  predictedResult: "string",
  verdict: "string",
  isNoChange: "boolean",
  skipReason: "string",
} as const;

/**
 * Formats a compiled `@seatd/gym` `LessonPlan` for batch-mode child `attach` inside a parent campaign rule.
 *
 * The parent rule spends 1 request while Seatd's `BatchRunner` executes all slots of `lessonPlan.batch`
 * concurrently with zero outside driver.
 */
function lessonAttachment(
  lessonPlan: LessonPlan,
  initialOverrides?: Fields,
): { readonly proposal: string; readonly batch: string } {
  let { source } = lessonPlan;
  if (initialOverrides !== undefined) {
    source = { ...source, initial: { ...source.initial, ...initialOverrides } };
  }
  const slotPlan = compileProgram(source, lessonPlan.objective);
  const batchManifest = {
    completion: {},
    ...lessonPlan.batch,
  };
  return {
    proposal: JSON.stringify(slotPlan),
    batch: JSON.stringify(batchManifest),
  };
}

export {
  lessonAttachment,
  REVIEW_AUDIT_INPUT_SHAPE,
  REVIEW_COMPLETED_SHAPE,
  REVIEW_SETTLED_SHAPE,
  REVIEW_SKIPPED_SHAPE,
};
