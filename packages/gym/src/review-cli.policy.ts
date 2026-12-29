import type { ReviewAuditInput } from "./review.types.ts";
import { isPathEqualOrWithin, type ResolvedSealedPath } from "./review-sandbox.policy.ts";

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

interface MutableCliState {
  isJsonl: boolean;
  cwd: string;
  sealedPaths: string[];
  readOnlyFrom: string[];
  extraInstructions: string | undefined;
  verdictOptions: string[];
  skillPath: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  maxTurns: number;
  timeoutMs: number;
  allowedHosts: string[];
  completedEvent: string;
  skippedEvent: string;
  triggerEvent: string;
  triesPath: string;
  logsPath: string;
  dataPath: string;
  mlflowUri: string;
  historyPath: string;
  contextSummary: string;
}

type ValueOptionHandler = (state: MutableCliState, optionValue: string) => void;

function aboveZero(option: string, optionValue: string): number {
  const amount = Number(optionValue);
  if (!(Number.isFinite(amount) && amount > 0)) {
    throw new Error(`Expected a number above zero after ${option}, not '${optionValue}'`);
  }
  return amount;
}

const VALUE_OPTION_HANDLERS: Readonly<Record<string, ValueOptionHandler>> = {
  "--cwd": (state: MutableCliState, optionValue: string): void => {
    state.cwd = optionValue;
  },
  "--sealed": (state: MutableCliState, optionValue: string): void => {
    state.sealedPaths.push(optionValue);
  },
  "--read-only-from": (state: MutableCliState, optionValue: string): void => {
    state.readOnlyFrom.push(optionValue);
  },
  "--instructions": (state: MutableCliState, optionValue: string): void => {
    state.extraInstructions = optionValue;
  },
  "--verdict-option": (state: MutableCliState, optionValue: string): void => {
    state.verdictOptions.push(optionValue);
  },
  "--skill": (state: MutableCliState, optionValue: string): void => {
    state.skillPath = optionValue;
  },
  "--model": (state: MutableCliState, optionValue: string): void => {
    state.model = optionValue;
  },
  "--effort": (state: MutableCliState, optionValue: string): void => {
    state.effort = optionValue;
  },
  "--max-turns": (state: MutableCliState, optionValue: string): void => {
    state.maxTurns = aboveZero("--max-turns", optionValue);
  },
  "--timeout-ms": (state: MutableCliState, optionValue: string): void => {
    state.timeoutMs = aboveZero("--timeout-ms", optionValue);
  },
  "--allow-host": (state: MutableCliState, optionValue: string): void => {
    state.allowedHosts.push(optionValue);
  },
  "--completed-event": (state: MutableCliState, optionValue: string): void => {
    state.completedEvent = optionValue;
  },
  "--skipped-event": (state: MutableCliState, optionValue: string): void => {
    state.skippedEvent = optionValue;
  },
  "--trigger": (state: MutableCliState, optionValue: string): void => {
    state.triggerEvent = optionValue;
  },
  "--tries": (state: MutableCliState, optionValue: string): void => {
    state.triesPath = optionValue;
  },
  "--logs": (state: MutableCliState, optionValue: string): void => {
    state.logsPath = optionValue;
  },
  "--data": (state: MutableCliState, optionValue: string): void => {
    state.dataPath = optionValue;
  },
  "--mlflow": (state: MutableCliState, optionValue: string): void => {
    state.mlflowUri = optionValue;
  },
  "--history": (state: MutableCliState, optionValue: string): void => {
    state.historyPath = optionValue;
  },
  "--summary": (state: MutableCliState, optionValue: string): void => {
    state.contextSummary = optionValue;
  },
};

function createDefaultCliState(): MutableCliState {
  return {
    isJsonl: false,
    cwd: "",
    sealedPaths: [],
    readOnlyFrom: [],
    extraInstructions: undefined,
    verdictOptions: [],
    skillPath: undefined,
    model: undefined,
    effort: undefined,
    maxTurns: DEFAULT_MAX_TURNS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    allowedHosts: [],
    completedEvent: "ReviewCompleted",
    skippedEvent: "ReviewSkipped",
    triggerEvent: "manual.review",
    triesPath: "",
    logsPath: "",
    dataPath: "",
    mlflowUri: "",
    historyPath: "",
    contextSummary: "",
  };
}

function buildWorkerConfigFromState(state: MutableCliState): ReviewWorkerConfig {
  return {
    cwd: state.cwd,
    sealedPaths: state.sealedPaths,
    ...(state.readOnlyFrom.length > 0 && { readOnlyFrom: state.readOnlyFrom }),
    ...(state.extraInstructions !== undefined && { extraInstructions: state.extraInstructions }),
    ...(state.verdictOptions.length > 0 && { verdictOptions: state.verdictOptions }),
    ...(state.skillPath !== undefined && { skillPath: state.skillPath }),
    ...(state.model !== undefined && { model: state.model }),
    ...(state.effort !== undefined && { effort: state.effort }),
    maxTurns: state.maxTurns,
    timeoutMs: state.timeoutMs,
    allowedHosts: state.allowedHosts,
    completedEvent: state.completedEvent,
    skippedEvent: state.skippedEvent,
  };
}

function parseReviewCliArgs(argv: readonly string[]): ParsedReviewCli {
  const state = createDefaultCliState();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--jsonl") {
      state.isJsonl = true;
    } else {
      const setter = VALUE_OPTION_HANDLERS[token];
      if (setter === undefined) {
        throw new Error(`Unrecognized review option: ${token}`);
      }
      index += 1;
      const optionValue = argv[index];
      if (optionValue === undefined) {
        throw new Error(`Expected a value after ${token}`);
      }
      setter(state, optionValue);
    }
  }
  return {
    isJsonl: state.isJsonl,
    config: buildWorkerConfigFromState(state),
    singleInput: {
      triggerEvent: state.triggerEvent,
      triesPath: state.triesPath,
      logsPath: state.logsPath,
      dataPath: state.dataPath,
      mlflowUri: state.mlflowUri,
      historyPath: state.historyPath,
      contextSummary: state.contextSummary,
    },
  };
}

function isObjectMap(candidate: unknown): candidate is Record<string, unknown> {
  return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);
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
  if (!isObjectMap(parsed)) {
    throw new Error("Expected JSON object frame");
  }
  let requestId = String(parsed.id ?? "");
  if (typeof parsed.id === "string") {
    requestId = parsed.id;
  }
  let rawArgs: Record<string, unknown> = {};
  if (isObjectMap(parsed.arguments)) {
    rawArgs = parsed.arguments;
  } else if (isObjectMap(parsed.input)) {
    rawArgs = parsed.input;
  }
  return {
    requestId,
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
      isPathEqualOrWithin(cwdTarget.realPath, sealed.realPath) ||
      isPathEqualOrWithin(cwdTarget.requestedPath, sealed.requestedPath)
    ) {
      return `cwd '${cwdTarget.requestedPath}' cannot lie inside sealed path '${sealed.requestedPath}'`;
    }
  }
  const candidates = [input.triesPath, input.logsPath, input.dataPath, input.historyPath]
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("/"));
  for (const candidate of candidates) {
    for (const sealed of sealedTargets) {
      if (
        isPathEqualOrWithin(candidate, sealed.requestedPath) ||
        isPathEqualOrWithin(candidate, sealed.realPath)
      ) {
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
export { checkInputsOutsideSealed, parseJsonlFrame, parseReviewCliArgs, validateConfigPaths };
