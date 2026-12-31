import { cap, port } from "@seatd/program/program";
import type {
  ReviewSettled,
  TrainingReviewConfig,
  TrainingReviewRules,
  TrainingReviewRulesOptions,
  TrainingReviewUnit,
} from "./review.types.ts";
import { DEFAULT_MAX_TURNS, DEFAULT_TIMEOUT_MS } from "./review-cli.policy.ts";
import {
  assertStaticAbsolutePath,
  isReviewExpr,
  splitReviewPathList,
  validatePathExpr,
} from "./review-paths.policy.ts";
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

function resolveStaticCwd(cwd: TrainingReviewConfig["cwd"]): string | undefined {
  if (cwd === undefined) {
    return undefined;
  }
  if (typeof cwd === "string") {
    assertStaticAbsolutePath(cwd, "trainingReview requires an absolute cwd");
    return cwd;
  }
  validatePathExpr(cwd, "trainingReview requires an absolute cwd");
  if (cwd.op === "lit" && typeof cwd.value === "string") {
    return cwd.value;
  }
  return undefined;
}

function validateReviewConfig(config: TrainingReviewConfig): {
  readonly staticCwd: string | undefined;
  readonly staticSealedPaths: readonly string[];
  readonly staticReadOnlyFrom: readonly string[];
} {
  const staticCwd = resolveStaticCwd(config.cwd);
  const sealed = splitReviewPathList(config.sealedPaths);
  const readOnly = splitReviewPathList(config.readOnlyFrom);
  return {
    staticCwd,
    staticSealedPaths: sealed.staticPaths,
    staticReadOnlyFrom: readOnly.staticPaths,
  };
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

function buildReviewRunnerArgv(
  config: TrainingReviewConfig,
  staticPaths: {
    readonly staticCwd: string | undefined;
    readonly staticSealedPaths: readonly string[];
    readonly staticReadOnlyFrom: readonly string[];
  },
): readonly string[] {
  const args = [...(config.runnerCmd ?? defaultReviewRunnerCmd()), "--jsonl"];
  if (staticPaths.staticCwd !== undefined) {
    args.push("--cwd", staticPaths.staticCwd);
  }
  for (const sealed of staticPaths.staticSealedPaths) {
    args.push("--sealed", sealed);
  }
  for (const allowedRoot of staticPaths.staticReadOnlyFrom) {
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
  const staticPaths = validateReviewConfig(config);
  const hasExplicitEmptyLists =
    config.cwd !== undefined &&
    !isReviewExpr(config.cwd) &&
    Array.isArray(config.sealedPaths) &&
    config.sealedPaths.length === 0 &&
    Array.isArray(config.readOnlyFrom) &&
    config.readOnlyFrom.length === 0;
  if (hasExplicitEmptyLists) {
    throw new Error("trainingReview requires at least one absolute sealedPaths or readOnlyFrom entry");
  }
  const completedEvent = config.outcomes?.completed ?? "ReviewCompleted";
  const skippedEvent = config.outcomes?.skipped ?? "ReviewSkipped";
  if (completedEvent === skippedEvent) {
    throw new Error("trainingReview completed and skipped outcome names must be distinct");
  }
  const capability = cap.program(id, {
    cmd: buildReviewRunnerArgv(config, staticPaths),
    cwd: staticPaths.staticCwd ?? process.cwd(),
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
      rules: buildReviewControllers(id, events, { config, rulesOptions: options }),
      settledPort: port<ReviewSettled>(SETTLED_EVENT, REVIEW_SETTLED_SHAPE),
    };
  }
  return { id, config, capability, completedEvent, skippedEvent, rules };
}

export { setDefaultReviewRunnerCmd, trainingReview };
