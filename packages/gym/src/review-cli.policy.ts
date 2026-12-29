import { isPathWithin } from "@seatd/host/confinement.port";
import type { ReviewAuditInput } from "./review.types.ts";
import { isRecord } from "./review-envelope.policy.ts";
import { absoluteInputPaths, type ResolvedSealedPath } from "./review-sandbox.policy.ts";

const DEFAULT_MAX_TURNS = 24;
const DEFAULT_TIMEOUT_MS = 600_000;

interface ReviewWorkerConfig {
  readonly cwd: string;
  readonly sealedPaths: readonly string[];
  readonly readOnlyFrom?: readonly string[] | undefined;
  readonly extraInstructions?: string | undefined;
  readonly verdictOptions?: readonly string[] | undefined;
  readonly skillPath?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly maxTurns: number;
  readonly timeoutMs: number;
  readonly allowedHosts: readonly string[];
  readonly completedEvent: string;
  readonly skippedEvent: string;
  readonly customInnerArgv?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly hostname?: string | undefined;
}

interface ParsedReviewCli {
  readonly isJsonl: boolean;
  readonly config: ReviewWorkerConfig;
  readonly singleInput: ReviewAuditInput;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type TextKey =
  | "cwd"
  | "extraInstructions"
  | "skillPath"
  | "model"
  | "effort"
  | "completedEvent"
  | "skippedEvent";
type ListKey = "sealedPaths" | "readOnlyFrom" | "verdictOptions" | "allowedHosts";
type CliOption =
  | { readonly kind: "text"; readonly key: TextKey }
  | { readonly kind: "list"; readonly key: ListKey }
  | { readonly kind: "limit"; readonly key: "maxTurns" | "timeoutMs" }
  | { readonly kind: "input"; readonly key: keyof ReviewAuditInput };

interface CliDraft {
  readonly config: Mutable<ReviewWorkerConfig> & Record<ListKey, string[]>;
  readonly singleInput: Mutable<ReviewAuditInput>;
}

const CLI_OPTIONS: ReadonlyMap<string, CliOption> = new Map<string, CliOption>([
  ["--cwd", { kind: "text", key: "cwd" }],
  ["--sealed", { kind: "list", key: "sealedPaths" }],
  ["--read-only-from", { kind: "list", key: "readOnlyFrom" }],
  ["--instructions", { kind: "text", key: "extraInstructions" }],
  ["--verdict-option", { kind: "list", key: "verdictOptions" }],
  ["--skill", { kind: "text", key: "skillPath" }],
  ["--model", { kind: "text", key: "model" }],
  ["--effort", { kind: "text", key: "effort" }],
  ["--max-turns", { kind: "limit", key: "maxTurns" }],
  ["--timeout-ms", { kind: "limit", key: "timeoutMs" }],
  ["--allow-host", { kind: "list", key: "allowedHosts" }],
  ["--completed-event", { kind: "text", key: "completedEvent" }],
  ["--skipped-event", { kind: "text", key: "skippedEvent" }],
  ["--trigger", { kind: "input", key: "triggerEvent" }],
  ["--tries", { kind: "input", key: "triesPath" }],
  ["--logs", { kind: "input", key: "logsPath" }],
  ["--data", { kind: "input", key: "dataPath" }],
  ["--mlflow", { kind: "input", key: "mlflowUri" }],
  ["--history", { kind: "input", key: "historyPath" }],
  ["--summary", { kind: "input", key: "contextSummary" }],
]);

function aboveZero(option: string, optionValue: string): number {
  const amount = Number(optionValue);
  if (!(Number.isFinite(amount) && amount > 0)) {
    throw new Error(`Expected a number above zero after ${option}, not '${optionValue}'`);
  }
  return amount;
}

function emptyDraft(): CliDraft {
  return {
    config: {
      cwd: "",
      sealedPaths: [],
      readOnlyFrom: [],
      verdictOptions: [],
      maxTurns: DEFAULT_MAX_TURNS,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      allowedHosts: [],
      completedEvent: "ReviewCompleted",
      skippedEvent: "ReviewSkipped",
    },
    singleInput: {
      triggerEvent: "manual.review",
      triesPath: "",
      logsPath: "",
      dataPath: "",
      mlflowUri: "",
      historyPath: "",
      contextSummary: "",
    },
  };
}

function setOption({ config, singleInput }: CliDraft, token: string, optionValue: string | undefined): void {
  const option = CLI_OPTIONS.get(token);
  if (option === undefined) {
    throw new Error(`Unrecognized review option: ${token}`);
  }
  if (optionValue === undefined) {
    throw new Error(`Expected a value after ${token}`);
  }
  if (option.kind === "text") {
    config[option.key] = optionValue;
  } else if (option.kind === "list") {
    config[option.key].push(optionValue);
  } else if (option.kind === "limit") {
    config[option.key] = aboveZero(token, optionValue);
  } else {
    singleInput[option.key] = optionValue;
  }
}

function parseReviewCliArgs(argv: readonly string[]): ParsedReviewCli {
  const draft = emptyDraft();
  let isJsonl = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--jsonl") {
      isJsonl = true;
    } else {
      index += 1;
      setOption(draft, token, argv[index]);
    }
  }
  return { isJsonl, ...draft };
}

function stringField(record: Record<string, unknown>, key: keyof ReviewAuditInput, fallback = ""): string {
  const value = record[key];
  if (typeof value === "string") {
    return value;
  }
  return fallback;
}

function parseJsonlFrame(rawText: string): {
  readonly requestId: string;
  readonly input: ReviewAuditInput;
} {
  const parsed: unknown = JSON.parse(rawText);
  if (!isRecord(parsed)) {
    throw new Error("Expected JSON object frame");
  }
  let rawArgs: Record<string, unknown> = {};
  if (isRecord(parsed.arguments)) {
    rawArgs = parsed.arguments;
  }
  return {
    requestId: String(parsed.id ?? ""),
    input: {
      triggerEvent: stringField(rawArgs, "triggerEvent", "program.event"),
      triesPath: stringField(rawArgs, "triesPath"),
      logsPath: stringField(rawArgs, "logsPath"),
      dataPath: stringField(rawArgs, "dataPath"),
      mlflowUri: stringField(rawArgs, "mlflowUri"),
      historyPath: stringField(rawArgs, "historyPath"),
      contextSummary: stringField(rawArgs, "contextSummary"),
    },
  };
}

function checkInputsOutsideSealed(
  cwdTarget: ResolvedSealedPath,
  input: ReviewAuditInput,
  sealedTargets: readonly ResolvedSealedPath[],
): string | undefined {
  for (const sealed of sealedTargets) {
    if (
      isPathWithin(cwdTarget.realPath, sealed.realPath) ||
      isPathWithin(cwdTarget.requestedPath, sealed.requestedPath)
    ) {
      return `cwd '${cwdTarget.requestedPath}' cannot lie inside sealed path '${sealed.requestedPath}'`;
    }
  }
  for (const candidate of absoluteInputPaths(input)) {
    for (const sealed of sealedTargets) {
      if (isPathWithin(candidate, sealed.requestedPath) || isPathWithin(candidate, sealed.realPath)) {
        return `input path '${candidate}' lies inside sealed path '${sealed.requestedPath}'`;
      }
    }
  }
  return undefined;
}

function validateConfigPaths(config: ReviewWorkerConfig): string | undefined {
  const allowedRoots = config.readOnlyFrom ?? [];
  if (!config.cwd.startsWith("/") || (config.sealedPaths.length === 0 && allowedRoots.length === 0)) {
    return "cwd must be absolute and at least one sealedPaths or readOnlyFrom entry is required";
  }
  const invalidPath = [...config.sealedPaths, ...allowedRoots].find(
    (entry) => !entry.startsWith("/") || entry.includes("\0"),
  );
  if (invalidPath !== undefined) {
    return `invalid path '${invalidPath}'`;
  }
  return undefined;
}

export type { ParsedReviewCli, ReviewWorkerConfig };
export {
  checkInputsOutsideSealed,
  DEFAULT_MAX_TURNS,
  DEFAULT_TIMEOUT_MS,
  parseJsonlFrame,
  parseReviewCliArgs,
  validateConfigPaths,
};
