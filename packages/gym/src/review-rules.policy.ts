import { validateExpr } from "@seatd/program/expr";
import { type Expr, type Fields, type Port, type Reducer, reduce } from "@seatd/program/program";
import type { AuthoredController, TrainingReviewConfig, TrainingReviewRulesOptions } from "./review.types.ts";
import {
  assignCwdRequestArg,
  assignPathListRequestArg,
  collectExprStateKeys,
} from "./review-paths.policy.ts";
import { REVIEW_SETTLED_SHAPE } from "./review-shapes.policy.ts";

const SETTLED_EVENT = "ReviewSettled";

type ScalarAuditInputKey =
  | "triggerEvent"
  | "triesPath"
  | "logsPath"
  | "dataPath"
  | "mlflowUri"
  | "historyPath"
  | "contextSummary";

const SCALAR_INPUT_KEYS: readonly ScalarAuditInputKey[] = [
  "triggerEvent",
  "triesPath",
  "logsPath",
  "dataPath",
  "mlflowUri",
  "historyPath",
  "contextSummary",
];

function triggerName(when: string | Port): string {
  if (typeof when === "string") {
    return when;
  }
  return when.name;
}

function assignScalarInputArgs(
  options: TrainingReviewRulesOptions,
  defaultTrigger: string,
  target: {
    readonly reads: Record<string, string>;
    readonly payload: Record<string, Expr>;
    readonly stateKeys: Set<string>;
  },
): void {
  for (const key of SCALAR_INPUT_KEYS) {
    const stateField = options.reads?.[key];
    const exprField = options.payload?.[key];
    if (stateField !== undefined && stateField.length > 0) {
      target.reads[key] = stateField;
      target.stateKeys.add(stateField);
    } else if (exprField === undefined) {
      let defaultText = "";
      if (key === "triggerEvent") {
        defaultText = defaultTrigger;
      }
      target.payload[key] = { op: "lit", value: options.defaults?.[key] ?? defaultText };
    } else {
      validateExpr(exprField);
      collectExprStateKeys(exprField, target.stateKeys);
      target.payload[key] = exprField;
    }
  }
}

function buildAuditRequestArgs(
  config: TrainingReviewConfig,
  options: TrainingReviewRulesOptions,
  validation?: { readonly shouldRequireCompletePaths?: boolean },
): {
  readonly reads: Record<string, string>;
  readonly payload: Record<string, Expr>;
  readonly stateKeys: readonly string[];
} {
  const reads: Record<string, string> = {};
  const payload: Record<string, Expr> = {};
  const stateKeys = new Set<string>();
  assignScalarInputArgs(options, triggerName(options.when), { reads, payload, stateKeys });
  const hasCwd = assignCwdRequestArg(config, options, { reads, payload, stateKeys });
  const hasSealed = assignPathListRequestArg("sealedPaths", config, {
    rulesOptions: options,
    reads,
    payload,
    stateKeys,
  });
  const hasReadOnly = assignPathListRequestArg("readOnlyFrom", config, {
    rulesOptions: options,
    reads,
    payload,
    stateKeys,
  });
  if (validation?.shouldRequireCompletePaths === true) {
    if (!hasCwd) {
      throw new Error("trainingReview requires an absolute cwd or runtime cwd expression");
    }
    if (!(hasSealed || hasReadOnly)) {
      throw new Error("trainingReview requires at least one sealedPaths or readOnlyFrom entry");
    }
  }
  return { reads, payload, stateKeys: [...stateKeys] };
}

function buildReviewStateAndReducers(
  id: string,
  events: { readonly completedEvent: string; readonly skippedEvent: string },
): { readonly initial: Fields; readonly reducers: readonly Reducer[] } {
  const initial: Fields = {
    reviewStatus: "idle",
    reviewEvidence: "",
    reviewCause: "",
    reviewStrongestOtherCause: "",
    reviewProposedChange: "",
    reviewPredictedResult: "",
    reviewVerdict: "",
    isReviewNoChange: true,
    reviewSkipReason: "",
    reviewSkipDetail: "",
  };
  const reducers: readonly Reducer[] = [
    reduce(
      { id: `${id}.recordCompleted`, when: events.completedEvent },
      {
        reviewStatus: "status",
        reviewEvidence: "evidence",
        reviewCause: "cause",
        reviewStrongestOtherCause: "strongestOtherCause",
        reviewProposedChange: "proposedChange",
        reviewPredictedResult: "predictedResult",
        reviewVerdict: "verdict",
        isReviewNoChange: "isNoChange",
      },
    ),
    reduce(
      { id: `${id}.recordSkipped`, when: events.skippedEvent },
      { reviewStatus: "status", reviewSkipReason: "reason", reviewSkipDetail: "detail" },
    ),
  ];
  return { initial, reducers };
}

function buildReviewControllers(
  id: string,
  events: { readonly completedEvent: string; readonly skippedEvent: string },
  options: {
    readonly config: TrainingReviewConfig;
    readonly rulesOptions: TrainingReviewRulesOptions;
  },
): readonly AuthoredController[] {
  const { reads, payload, stateKeys } = buildAuditRequestArgs(options.config, options.rulesOptions, {
    shouldRequireCompletePaths: true,
  });
  const whenName = triggerName(options.rulesOptions.when);
  const actionKey = `${id}.audit`;
  const ports = { [SETTLED_EVENT]: REVIEW_SETTLED_SHAPE };
  return [
    {
      id: `${id}.startAudit`,
      when: whenName,
      ...(stateKeys.length > 0 && { reads: stateKeys }),
      requests: [actionKey],
      intent: {
        kind: "request",
        action: actionKey,
        reads,
        ...(Object.keys(payload).length > 0 && { payload }),
      },
    },
    {
      id: `${id}.onCompleted`,
      when: events.completedEvent,
      emits: [SETTLED_EVENT],
      ports,
      intent: {
        kind: "emit",
        port: SETTLED_EVENT,
        payload: {
          reviewStatus: { op: "lit", value: "completed" },
          proposedChange: { op: "event", path: ["proposedChange"] },
          predictedResult: { op: "event", path: ["predictedResult"] },
          verdict: { op: "event", path: ["verdict"] },
          isNoChange: { op: "event", path: ["isNoChange"] },
          skipReason: { op: "lit", value: "" },
        },
      },
    },
    {
      id: `${id}.onSkipped`,
      when: events.skippedEvent,
      emits: [SETTLED_EVENT],
      ports,
      intent: {
        kind: "emit",
        port: SETTLED_EVENT,
        payload: {
          reviewStatus: { op: "lit", value: "skipped" },
          proposedChange: { op: "lit", value: "no_change" },
          predictedResult: { op: "lit", value: "" },
          verdict: { op: "lit", value: "" },
          isNoChange: { op: "lit", value: true },
          skipReason: { op: "event", path: ["reason"] },
        },
      },
    },
  ];
}

export type { ScalarAuditInputKey };
export {
  buildAuditRequestArgs,
  buildReviewControllers,
  buildReviewStateAndReducers,
  SCALAR_INPUT_KEYS,
  SETTLED_EVENT,
};
