import { type Fields, isStateValue, isToken, type StateValue } from "./expr.policy.ts";
import { isRecord } from "./schema.policy.ts";

const PROPOSAL_ENVELOPE_TAG = "seatdProposal";
const PROPOSAL_ENVELOPE_VERSION = "v1";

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

export type { ProposalEnvelope, TsProposalOptions };
export {
  instantiate,
  PROPOSAL_ENVELOPE_TAG,
  PROPOSAL_ENVELOPE_VERSION,
  serializeProposal,
  stripCompilerLocations,
  tsProposal,
};
