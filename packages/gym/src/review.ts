import { cap, port } from "@seatd/program";
import type {
  TrainingReviewConfig,
  TrainingReviewRules,
  TrainingReviewRulesOptions,
  TrainingReviewUnit,
} from "./review.types.ts";
import {
  validateReviewFinding as checkReviewFinding,
  buildReviewFindingJsonSchema as makeReviewFindingJsonSchema,
  REVIEW_FINDING_JSON_SCHEMA as reviewFindingJsonSchema,
} from "./review-finding.policy.ts";
import { detectRentalHost as checkRentalHost } from "./review-host.policy.ts";
import { buildReviewAuditPrompt as makeReviewAuditPrompt } from "./review-prompt.policy.ts";
import { buildReviewControllers, buildReviewStateAndReducers } from "./review-rules.policy.ts";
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

function normalizePathList(value: string | readonly string[] | undefined): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (typeof value === "string") {
    return [value];
  }
  return value;
}

function validateReviewConfig(config: TrainingReviewConfig): void {
  if (config.cwd.trim().length === 0 || !config.cwd.startsWith("/") || config.cwd.includes("\0")) {
    throw new Error("trainingReview requires an absolute cwd");
  }
  const sealedPaths = config.sealedPaths ?? [];
  const readOnlyFrom = normalizePathList(config.readOnlyFrom);
  if (sealedPaths.length === 0 && readOnlyFrom.length === 0) {
    throw new Error("trainingReview requires at least one absolute sealedPaths or readOnlyFrom entry");
  }
  for (const entry of [...sealedPaths, ...readOnlyFrom]) {
    if (entry.trim().length === 0 || !entry.startsWith("/") || entry.includes("\0")) {
      throw new Error(`trainingReview requires absolute paths without NUL bytes, got '${entry}'`);
    }
  }
}

function defaultReviewRunnerCmd(): readonly string[] {
  if (import.meta.dir.startsWith("/$bunfs/")) {
    return [process.execPath, "review"];
  }
  return [process.execPath, `${import.meta.dir}/review-worker.adapter.ts`];
}

function appendOptionalConfigFlags(args: string[], config: TrainingReviewConfig): void {
  if (config.extraInstructions !== undefined && config.extraInstructions.trim().length > 0) {
    args.push("--instructions", config.extraInstructions);
  }
  for (const verdictOption of config.verdictOptions ?? []) {
    if (verdictOption.trim().length > 0) {
      args.push("--verdict-option", verdictOption.trim());
    }
  }
  if (config.outcomes?.completed !== undefined) {
    args.push("--completed-event", config.outcomes.completed);
  }
  if (config.outcomes?.skipped !== undefined) {
    args.push("--skipped-event", config.outcomes.skipped);
  }
  if (config.skillPath !== undefined && config.skillPath.trim().length > 0) {
    args.push("--skill", config.skillPath);
  }
  if (config.model !== undefined && config.model.trim().length > 0) {
    args.push("--model", config.model);
  }
  if (config.effort !== undefined && config.effort.trim().length > 0) {
    args.push("--effort", config.effort);
  }
}

function buildReviewRunnerArgv(config: TrainingReviewConfig): readonly string[] {
  const args = [...(config.runnerCmd ?? defaultReviewRunnerCmd()), "--jsonl", "--cwd", config.cwd];
  for (const sealed of config.sealedPaths ?? []) {
    args.push("--sealed", sealed);
  }
  for (const allowedRoot of normalizePathList(config.readOnlyFrom)) {
    args.push("--read-only-from", allowedRoot);
  }
  appendOptionalConfigFlags(args, config);
  args.push("--max-turns", String(config.maxTurns ?? DEFAULT_MAX_TURNS));
  args.push("--timeout-ms", String(config.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  for (const host of config.allowedHosts ?? []) {
    args.push("--allow-host", host);
  }
  return args;
}

function trainingReview(id: string, config: TrainingReviewConfig): TrainingReviewUnit {
  if (id.trim().length === 0 || id.includes("\0")) {
    throw new Error("trainingReview requires a non-empty capability id");
  }
  validateReviewConfig(config);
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
      readonly verdict: string;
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
const buildReviewFindingJsonSchema: typeof makeReviewFindingJsonSchema = makeReviewFindingJsonSchema;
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
  buildReviewFindingJsonSchema,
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
