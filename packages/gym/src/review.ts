import { cap, type Expr, type Fields, type Port, port, type Reducer, reduce } from "@seatd/program";
import type {
  AuthoredController,
  ReviewAuditInput,
  TrainingReviewConfig,
  TrainingReviewRules,
  TrainingReviewRulesOptions,
  TrainingReviewUnit,
} from "./review.types.ts";
import {
  validateReviewFinding as checkReviewFinding,
  REVIEW_FINDING_JSON_SCHEMA as reviewFindingJsonSchema,
} from "./review-finding.policy.ts";
import { detectRentalHost as checkRentalHost } from "./review-host.policy.ts";
import { buildReviewAuditPrompt as makeReviewAuditPrompt } from "./review-prompt.policy.ts";
import {
  lessonAttachment as makeLessonAttachment,
  REVIEW_AUDIT_INPUT_SHAPE as reviewAuditInputShape,
  REVIEW_COMPLETED_SHAPE as reviewCompletedShape,
  REVIEW_SETTLED_SHAPE as reviewSettledShape,
  REVIEW_SKIPPED_SHAPE as reviewSkippedShape,
} from "./review-shapes.policy.ts";

const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_CLEANUP_MS = 10_000;
const DEFAULT_MAX_TURNS = 24;
const INPUT_KEYS: readonly (keyof ReviewAuditInput)[] = [
  "triggerEvent",
  "triesPath",
  "logsPath",
  "dataPath",
  "mlflowUri",
  "historyPath",
  "contextSummary",
];

function validateSealedPaths(cwd: string, sealedPaths: readonly string[]): void {
  if (cwd.trim().length === 0 || !cwd.startsWith("/") || cwd.includes("\0")) {
    throw new Error("trainingReview requires an absolute cwd");
  }
  if (sealedPaths.length === 0) {
    throw new Error("trainingReview requires at least one absolute sealedPaths entry (confirm split)");
  }
  for (const entry of sealedPaths) {
    if (entry.trim().length === 0 || !entry.startsWith("/") || entry.includes("\0")) {
      throw new Error(`trainingReview requires absolute sealedPaths without NUL bytes, got '${entry}'`);
    }
  }
}

function defaultReviewRunnerCmd(): readonly string[] {
  if (import.meta.dir.startsWith("/$bunfs/")) {
    return [process.execPath, "review"];
  }
  return [process.execPath, `${import.meta.dir}/review-worker.adapter.ts`];
}

function buildReviewRunnerArgv(config: TrainingReviewConfig): readonly string[] {
  const base = [...(config.runnerCmd ?? defaultReviewRunnerCmd()), "--jsonl", "--cwd", config.cwd];
  for (const sealed of config.sealedPaths) {
    base.push("--sealed", sealed);
  }
  if (config.outcomes?.completed !== undefined) {
    base.push("--completed-event", config.outcomes.completed);
  }
  if (config.outcomes?.skipped !== undefined) {
    base.push("--skipped-event", config.outcomes.skipped);
  }
  if (config.skillPath !== undefined && config.skillPath.trim().length > 0) {
    base.push("--skill", config.skillPath);
  }
  if (config.model !== undefined && config.model.trim().length > 0) {
    base.push("--model", config.model);
  }
  if (config.effort !== undefined && config.effort.trim().length > 0) {
    base.push("--effort", config.effort);
  }
  base.push("--max-turns", String(config.maxTurns ?? DEFAULT_MAX_TURNS));
  base.push("--timeout-ms", String(config.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  for (const host of config.allowedHosts ?? []) {
    base.push("--allow-host", host);
  }
  return base;
}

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
  const ports = { [events.settledName]: reviewSettledShape };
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
          isNoChange: { op: "lit", value: true },
          skipReason: { op: "event", path: ["reason"] },
        },
      },
    },
  ];
}

function trainingReview(id: string, config: TrainingReviewConfig): TrainingReviewUnit {
  if (id.trim().length === 0 || id.includes("\0")) {
    throw new Error("trainingReview requires a non-empty capability id");
  }
  validateSealedPaths(config.cwd, config.sealedPaths);
  const completedEvent = config.outcomes?.completed ?? "ReviewCompleted";
  const skippedEvent = config.outcomes?.skipped ?? "ReviewSkipped";
  if (completedEvent === skippedEvent) {
    throw new Error("trainingReview completed and skipped outcome names must be distinct");
  }
  const capability = cap.program(id, {
    cmd: buildReviewRunnerArgv(config),
    cwd: config.cwd,
    workspace: "isolated",
    io: "jsonl",
    cleanupMs: DEFAULT_CLEANUP_MS,
    actions: {
      audit: {
        input: reviewAuditInputShape,
        outcomes: { [completedEvent]: reviewCompletedShape, [skippedEvent]: reviewSkippedShape },
      },
    },
  });
  function rules(options: TrainingReviewRulesOptions): TrainingReviewRules {
    const prefix = options.statePrefix ?? "review";
    const settledName = options.settledEvent ?? "ReviewSettled";
    const settledPort = port<{
      readonly reviewStatus: string;
      readonly proposedChange: string;
      readonly predictedResult: string;
      readonly isNoChange: boolean;
      readonly skipReason: string;
    }>(settledName, reviewSettledShape);
    const { initial, reducers } = buildReviewStateAndReducers(id, { completedEvent, skippedEvent }, prefix);
    const controllers = buildReviewControllers(id, { completedEvent, skippedEvent, settledName }, options);
    return { initial, reducers, rules: controllers, settledPort };
  }
  return { id, config, capability, completedEvent, skippedEvent, rules };
}

const lessonAttachment: typeof makeLessonAttachment = makeLessonAttachment;
const buildReviewAuditPrompt: typeof makeReviewAuditPrompt = makeReviewAuditPrompt;
const detectRentalHost: typeof checkRentalHost = checkRentalHost;
const validateReviewFinding: typeof checkReviewFinding = checkReviewFinding;
const REVIEW_FINDING_JSON_SCHEMA: typeof reviewFindingJsonSchema = reviewFindingJsonSchema;
const REVIEW_AUDIT_INPUT_SHAPE: typeof reviewAuditInputShape = reviewAuditInputShape;
const REVIEW_COMPLETED_SHAPE: typeof reviewCompletedShape = reviewCompletedShape;
const REVIEW_SETTLED_SHAPE: typeof reviewSettledShape = reviewSettledShape;
const REVIEW_SKIPPED_SHAPE: typeof reviewSkippedShape = reviewSkippedShape;

export type {
  RentalHostCheckOptions,
  RentalHostVerdict,
  ReviewAuditInput,
  ReviewFinding,
  ReviewFindingValidation,
  ReviewPromptOptions,
  TrainingReviewConfig,
  TrainingReviewOutcomes,
  TrainingReviewRules,
  TrainingReviewRulesOptions,
  TrainingReviewUnit,
  ValidateReviewFindingOptions,
} from "./review.types.ts";
export {
  buildReviewAuditPrompt,
  detectRentalHost,
  lessonAttachment,
  REVIEW_AUDIT_INPUT_SHAPE,
  REVIEW_COMPLETED_SHAPE,
  REVIEW_FINDING_JSON_SCHEMA,
  REVIEW_SETTLED_SHAPE,
  REVIEW_SKIPPED_SHAPE,
  trainingReview,
  validateReviewFinding,
};
