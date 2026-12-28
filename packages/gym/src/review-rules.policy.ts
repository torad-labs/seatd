import { type Expr, type Fields, type Port, type Reducer, reduce } from "@seatd/program";
import type { AuthoredController, ReviewAuditInput, TrainingReviewRulesOptions } from "./review.types.ts";
import { REVIEW_SETTLED_SHAPE } from "./review-shapes.policy.ts";

const INPUT_KEYS: readonly (keyof ReviewAuditInput)[] = [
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

function buildAuditRequestArgs(options: TrainingReviewRulesOptions): {
  readonly reads: Record<string, string>;
  readonly payload: Record<string, Expr>;
  readonly stateKeys: readonly string[];
} {
  const reads: Record<string, string> = {};
  const payload: Record<string, Expr> = {};
  const stateKeys = new Set<string>();
  const defaultTrigger = triggerName(options.when);
  for (const key of INPUT_KEYS) {
    const stateField = options.reads?.[key];
    if (stateField === undefined || stateField.length === 0) {
      let defaultVal = "";
      if (key === "triggerEvent") {
        defaultVal = defaultTrigger;
      }
      payload[key] = { op: "lit", value: options.defaults?.[key] ?? defaultVal };
    } else {
      reads[key] = stateField;
      stateKeys.add(stateField);
    }
  }
  return { reads, payload, stateKeys: [...stateKeys] };
}

function buildReviewStateAndReducers(
  id: string,
  events: { readonly completedEvent: string; readonly skippedEvent: string },
  prefix: string,
): { readonly initial: Fields; readonly reducers: readonly Reducer[] } {
  const head = prefix[0]?.toUpperCase() ?? "R";
  const statusKey = `${prefix}Status`;
  const evidenceKey = `${prefix}Evidence`;
  const causeKey = `${prefix}Cause`;
  const otherCauseKey = `${prefix}StrongestOtherCause`;
  const changeKey = `${prefix}ProposedChange`;
  const predictionKey = `${prefix}PredictedResult`;
  const verdictKey = `${prefix}Verdict`;
  const isNoChangeKey = `is${head}${prefix.slice(1)}NoChange`;
  const skipReasonKey = `${prefix}SkipReason`;
  const skipDetailKey = `${prefix}SkipDetail`;
  const initial: Fields = {
    [statusKey]: "idle",
    [evidenceKey]: "",
    [causeKey]: "",
    [otherCauseKey]: "",
    [changeKey]: "",
    [predictionKey]: "",
    [verdictKey]: "",
    [isNoChangeKey]: true,
    [skipReasonKey]: "",
    [skipDetailKey]: "",
  };
  const reducers: readonly Reducer[] = [
    reduce(
      { id: `${id}.recordCompleted`, when: events.completedEvent },
      {
        [statusKey]: "status",
        [evidenceKey]: "evidence",
        [causeKey]: "cause",
        [otherCauseKey]: "strongestOtherCause",
        [changeKey]: "proposedChange",
        [predictionKey]: "predictedResult",
        [verdictKey]: "verdict",
        [isNoChangeKey]: "isNoChange",
      },
    ),
    reduce(
      { id: `${id}.recordSkipped`, when: events.skippedEvent },
      { [statusKey]: "status", [skipReasonKey]: "reason", [skipDetailKey]: "detail" },
    ),
  ];
  return { initial, reducers };
}

function buildReviewControllers(
  id: string,
  events: { readonly completedEvent: string; readonly skippedEvent: string; readonly settledName: string },
  options: TrainingReviewRulesOptions,
): readonly AuthoredController[] {
  const { reads, payload, stateKeys } = buildAuditRequestArgs(options);
  const whenName = triggerName(options.when);
  const actionKey = `${id}.audit`;
  const ports = { [events.settledName]: REVIEW_SETTLED_SHAPE };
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
      emits: [events.settledName],
      ports,
      intent: {
        kind: "emit",
        port: events.settledName,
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
      emits: [events.settledName],
      ports,
      intent: {
        kind: "emit",
        port: events.settledName,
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

export { buildReviewControllers, buildReviewStateAndReducers };
