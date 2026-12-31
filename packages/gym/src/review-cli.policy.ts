import type { ReviewAuditInput } from "./review.types.ts";
import { isRecord } from "./review-envelope.policy.ts";
import type { ScalarAuditInputKey } from "./review-rules.policy.ts";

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
  readonly hasStdinFlag: boolean;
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
  | { readonly kind: "input"; readonly key: ScalarAuditInputKey };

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
  let hasStdinFlag = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--jsonl") {
      isJsonl = true;
    } else if (token === "--stdin") {
      hasStdinFlag = true;
    } else {
      index += 1;
      setOption(draft, token, argv[index]);
    }
  }
  return { isJsonl, hasStdinFlag, ...draft };
}

function stringField(record: Record<string, unknown>, key: ScalarAuditInputKey, fallback = ""): string {
  const rawField = record[key];
  if (typeof rawField === "string") {
    return rawField;
  }
  return fallback;
}

function parseOptionalPathListField(
  record: Record<string, unknown>,
  key: "sealedPaths" | "readOnlyFrom",
): readonly string[] | undefined {
  const rawList = record[key];
  if (rawList === undefined) {
    return undefined;
  }
  if (typeof rawList === "string") {
    if (rawList === "") {
      return [];
    }
    return [rawList];
  }
  if (!Array.isArray(rawList)) {
    throw new Error(`Expected string or string[] for audit ${key}`);
  }
  const validated: string[] = [];
  for (const entry of rawList) {
    if (typeof entry !== "string") {
      throw new Error(`Expected string or string[] for audit ${key}`);
    }
    validated.push(entry);
  }
  return validated;
}

function parseAuditArgumentsRecord(
  rawArgs: Record<string, unknown>,
  defaults?: Partial<ReviewAuditInput>,
): ReviewAuditInput {
  if (rawArgs.cwd !== undefined && typeof rawArgs.cwd !== "string") {
    throw new Error("Expected string for audit cwd");
  }
  const { cwd } = rawArgs;
  const sealedPaths = parseOptionalPathListField(rawArgs, "sealedPaths");
  const readOnlyFrom = parseOptionalPathListField(rawArgs, "readOnlyFrom");
  return {
    triggerEvent: stringField(rawArgs, "triggerEvent", defaults?.triggerEvent ?? "program.event"),
    triesPath: stringField(rawArgs, "triesPath", defaults?.triesPath ?? ""),
    logsPath: stringField(rawArgs, "logsPath", defaults?.logsPath ?? ""),
    dataPath: stringField(rawArgs, "dataPath", defaults?.dataPath ?? ""),
    mlflowUri: stringField(rawArgs, "mlflowUri", defaults?.mlflowUri ?? ""),
    historyPath: stringField(rawArgs, "historyPath", defaults?.historyPath ?? ""),
    contextSummary: stringField(rawArgs, "contextSummary", defaults?.contextSummary ?? ""),
    ...(cwd !== undefined && { cwd }),
    ...(sealedPaths !== undefined && { sealedPaths }),
    ...(readOnlyFrom !== undefined && { readOnlyFrom }),
  };
}

function unwrapArgumentsObject(
  rawText: string,
  label: string,
): {
  readonly parsed: Record<string, unknown>;
  readonly rawArgs: Record<string, unknown>;
} {
  const parsed: unknown = JSON.parse(rawText);
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object ${label}`);
  }
  let rawArgs: Record<string, unknown> = parsed;
  if (isRecord(parsed.arguments)) {
    rawArgs = parsed.arguments;
  }
  return { parsed, rawArgs };
}

function parseJsonlFrame(rawText: string): { readonly requestId: string; readonly input: ReviewAuditInput } {
  const { parsed, rawArgs } = unwrapArgumentsObject(rawText, "frame");
  return { requestId: String(parsed.id ?? ""), input: parseAuditArgumentsRecord(rawArgs) };
}

function parseStdioReviewInput(rawText: string, baseInput: ReviewAuditInput): ReviewAuditInput {
  const { rawArgs } = unwrapArgumentsObject(rawText, "on stdin");
  return parseAuditArgumentsRecord(rawArgs, baseInput);
}

export type { ParsedReviewCli, ReviewWorkerConfig };
export { DEFAULT_MAX_TURNS, DEFAULT_TIMEOUT_MS, parseJsonlFrame, parseReviewCliArgs, parseStdioReviewInput };
