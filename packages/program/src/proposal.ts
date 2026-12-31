import { type Fields, isStateValue, isToken, type StateValue } from "./expr.policy.ts";
import { isRecord } from "./schema.policy.ts";

const PROPOSAL_ENVELOPE_TAG = "seatdProposal";
const PROPOSAL_ENVELOPE_VERSION = "v1";
const BATCH_ENVELOPE_TAG = "seatdBatch";
const BATCH_ENVELOPE_VERSION = "v1";
const BATCH_PREFIX_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/u;

interface ProposalEnvelope {
  readonly seatdProposal: "v1";
  readonly templateJson?: string;
  readonly proposalPath?: string;
  readonly typescript?: string;
  readonly cwd?: string;
  readonly initial?: Fields;
  readonly batch?: StateValue;
}

interface TsProposalOptions {
  readonly initial?: Fields;
  readonly kind?: "file" | "inline";
  readonly cwd?: string;
  readonly batch?: StateValue;
}

type BatchSlotInput = string | { readonly id?: string | undefined; readonly subject: string };

interface BatchCompletionOptions {
  readonly maxReplacements?: number | undefined;
  readonly minimumSuccesses?: number | undefined;
  readonly stopAfterSuccesses?: number | undefined;
  readonly shouldPreemptOnStop?: boolean | undefined;
}

interface BatchFromOptions {
  readonly capacity: number;
  readonly maxActions?: number | undefined;
  readonly idPrefix?: string | undefined;
  readonly completion?: BatchCompletionOptions | undefined;
}

interface BatchEnvelope {
  readonly seatdBatch: "v1";
  readonly entries: readonly BatchSlotInput[];
  readonly capacity: number;
  readonly maxActions?: number;
  readonly idPrefix?: string;
  readonly completion?: BatchCompletionOptions;
}

function stripCompilerLocations(candidate: unknown): unknown {
  if (Array.isArray(candidate)) {
    return candidate.map(stripCompilerLocations);
  }
  if (isRecord(candidate)) {
    const cleaned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(candidate)) {
      if (!key.startsWith("__source_")) {
        cleaned[key] = stripCompilerLocations(entry);
      }
    }
    return cleaned;
  }
  return candidate;
}

function validateInitialOverrides(initial: Fields | undefined): Fields | undefined {
  if (initial === undefined) {
    return undefined;
  }
  if (!isRecord(initial)) {
    throw new Error("Expected an object of initial state overrides");
  }
  const validated: Record<string, StateValue> = {};
  for (const [key, entry] of Object.entries(initial)) {
    if (!(isToken(key) && isStateValue(entry))) {
      throw new Error(`Invalid initial state override for ${key}`);
    }
    validated[key] = entry;
  }
  return validated;
}

/**
 * Strips internal compiler location tags from a `Source`, `ProgramPlan`, or `LessonPlan` (`{ source, objective }`)
 * and returns its canonical JSON string representation.
 */
function serializeProposal(candidate: unknown): string {
  if (typeof candidate === "string") {
    const parsed: unknown = JSON.parse(candidate);
    if (!isRecord(parsed)) {
      throw new Error("Expected a JSON object proposal string");
    }
    return JSON.stringify(stripCompilerLocations(parsed));
  }
  if (!isRecord(candidate)) {
    throw new Error("Expected a Source, ProgramPlan, LessonPlan, or JSON proposal string");
  }
  return JSON.stringify(stripCompilerLocations(candidate));
}

/**
 * Packages a child `Source`, `ProgramPlan`, or `LessonPlan` with typed `initial` state overrides
 * for `attach` or `cap.subprogram` (`run` / `spawnLoop`) without manual string concatenation.
 */
function instantiate(template: unknown, initial?: Fields): string {
  const validatedInitial = validateInitialOverrides(initial);
  const envelope: ProposalEnvelope = {
    seatdProposal: PROPOSAL_ENVELOPE_VERSION,
    templateJson: serializeProposal(template),
    ...(validatedInitial !== undefined && { initial: validatedInitial }),
  };
  return JSON.stringify(envelope);
}

/**
 * Packages a runtime-authored `.ts` program path (or inline TypeScript source when `kind: "inline"`)
 * for confined compilation and `verifyLink` admission on `attach` or `cap.subprogram`.
 */
function tsProposal(sourceOrPath: string, options?: TsProposalOptions): string {
  if (typeof sourceOrPath !== "string" || sourceOrPath.trim().length === 0) {
    throw new Error("Expected a non-empty TypeScript proposal path or source");
  }
  const validatedInitial = validateInitialOverrides(options?.initial);
  if (options?.batch !== undefined && !isStateValue(options.batch)) {
    throw new Error("Expected bounded JSON batch value in tsProposal");
  }
  let sourceField: Pick<ProposalEnvelope, "proposalPath" | "typescript"> = { proposalPath: sourceOrPath };
  if (options?.kind === "inline") {
    sourceField = { typescript: sourceOrPath };
  }
  const envelope: ProposalEnvelope = {
    seatdProposal: PROPOSAL_ENVELOPE_VERSION,
    ...sourceField,
    ...(options?.cwd !== undefined && { cwd: options.cwd }),
    ...(validatedInitial !== undefined && { initial: validatedInitial }),
    ...(options?.batch !== undefined && { batch: options.batch }),
  };
  return JSON.stringify(envelope);
}

function validateBatchSlotEntry(entry: unknown): BatchSlotInput {
  if (typeof entry === "string") {
    return entry;
  }
  if (isRecord(entry) && typeof entry.subject === "string") {
    if (entry.id !== undefined && typeof entry.id !== "string") {
      throw new Error("Expected string slot id in batchFrom");
    }
    for (const key of Object.keys(entry)) {
      if (key !== "id" && key !== "subject") {
        throw new Error(`Unexpected slot field in batchFrom: ${key}`);
      }
    }
    return { ...(entry.id !== undefined && { id: entry.id }), subject: entry.subject };
  }
  throw new Error("Expected string subject or { id?, subject } slot object in batchFrom");
}

/**
 * Synthesizes a verified `Batch` manifest envelope directly from runtime string or `{ id?, subject }`
 * arrays for `attach` and `cap.subprogram` without external JSON-builder scripts.
 */
function batchFrom(entries: readonly BatchSlotInput[], options: BatchFromOptions): string {
  if (!Array.isArray(entries)) {
    throw new Error("Expected an array of batch entries in batchFrom");
  }
  if (
    !isRecord(options) ||
    typeof options.capacity !== "number" ||
    !Number.isSafeInteger(options.capacity) ||
    options.capacity < 1
  ) {
    throw new Error("Expected positive integer capacity in batchFrom");
  }
  if (
    options.maxActions !== undefined &&
    (typeof options.maxActions !== "number" ||
      !Number.isSafeInteger(options.maxActions) ||
      options.maxActions < 0)
  ) {
    throw new Error("Expected non-negative integer maxActions in batchFrom");
  }
  if (options.idPrefix !== undefined && !BATCH_PREFIX_PATTERN.test(options.idPrefix)) {
    throw new Error("Expected alphanumeric idPrefix in batchFrom");
  }
  const normalizedEntries = entries.map(validateBatchSlotEntry);
  const envelope: BatchEnvelope = {
    seatdBatch: BATCH_ENVELOPE_VERSION,
    entries: normalizedEntries,
    capacity: options.capacity,
    ...(options.maxActions !== undefined && { maxActions: options.maxActions }),
    ...(options.idPrefix !== undefined && { idPrefix: options.idPrefix }),
    ...(options.completion !== undefined && { completion: options.completion }),
  };
  return JSON.stringify(envelope);
}

export type {
  BatchCompletionOptions,
  BatchEnvelope,
  BatchFromOptions,
  BatchSlotInput,
  ProposalEnvelope,
  TsProposalOptions,
};
export {
  BATCH_ENVELOPE_TAG,
  BATCH_ENVELOPE_VERSION,
  batchFrom,
  instantiate,
  PROPOSAL_ENVELOPE_TAG,
  PROPOSAL_ENVELOPE_VERSION,
  serializeProposal,
  stripCompilerLocations,
  tsProposal,
};
