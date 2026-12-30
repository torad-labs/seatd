import { cap, port } from "@seatd/program/program";
import type {
  ReviewSettled,
  TrainingReviewConfig,
  TrainingReviewRules,
  TrainingReviewRulesOptions,
  TrainingReviewUnit,
} from "./review.types.ts";
import { DEFAULT_MAX_TURNS, DEFAULT_TIMEOUT_MS } from "./review-cli.policy.ts";
import { buildReviewControllers, buildReviewStateAndReducers, SETTLED_EVENT } from "./review-rules.policy.ts";
import {
  REVIEW_AUDIT_INPUT_SHAPE,
  REVIEW_COMPLETED_SHAPE,
  REVIEW_SETTLED_SHAPE,
  REVIEW_SKIPPED_SHAPE,
} from "./review-shapes.policy.ts";

const DEFAULT_CLEANUP_MS = 10_000;
let reviewRunnerOverride: readonly string[] | undefined;

function setDefaultReviewRunnerCmd(cmd: readonly string[]): void {
  reviewRunnerOverride = [...cmd];
}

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
  if (reviewRunnerOverride !== undefined && reviewRunnerOverride.length > 0) {
    return reviewRunnerOverride;
  }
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
        input: REVIEW_AUDIT_INPUT_SHAPE,
        outcomes: { [completedEvent]: REVIEW_COMPLETED_SHAPE, [skippedEvent]: REVIEW_SKIPPED_SHAPE },
      },
    },
  });
  function rules(options: TrainingReviewRulesOptions): TrainingReviewRules {
    const events = { completedEvent, skippedEvent };
    return {
      ...buildReviewStateAndReducers(id, events),
      rules: buildReviewControllers(id, events, options),
      settledPort: port<ReviewSettled>(SETTLED_EVENT, REVIEW_SETTLED_SHAPE),
    };
  }
  return { id, config, capability, completedEvent, skippedEvent, rules };
}

export { setDefaultReviewRunnerCmd, trainingReview };
