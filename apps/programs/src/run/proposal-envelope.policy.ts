import { PROPOSAL_ENVELOPE_TAG, PROPOSAL_ENVELOPE_VERSION } from "@seatd/program";
import { isStateValue, isToken } from "@seatd/program/expr";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

const TS_PATH_SUFFIX = /\.tsx?$/u;

interface TsProposalDescriptor {
  readonly proposalPath?: string;
  readonly typescript?: string;
  readonly cwd?: string;
}

interface UnwrappedProposal {
  readonly candidate?: JsonObject;
  readonly ts?: TsProposalDescriptor;
  readonly initial?: JsonObject;
  readonly batch?: JsonValue;
}

interface PrecompiledProposalInput {
  readonly compiledCandidate?: JsonObject;
  readonly batchFromTs?: JsonValue;
  readonly compileError?: Error;
}

function isTsPathString(raw: string): boolean {
  const trimmed = raw.trim();
  return !trimmed.startsWith("{") && TS_PATH_SUFFIX.test(trimmed);
}

function parseInitialField(raw: JsonValue | undefined): JsonObject | undefined {
  if (raw === undefined) {
    return undefined;
  }
  let parsed: JsonValue = raw;
  if (typeof raw === "string") {
    if (raw.trim().length === 0) {
      return undefined;
    }
    parsed = JSON.parse(raw);
  }
  if (!isJsonObjectValue(parsed)) {
    throw new Error("Expected initial state overrides to be a JSON object");
  }
  for (const [key, entry] of Object.entries(parsed)) {
    if (!(isToken(key) && isStateValue(entry))) {
      throw new Error(`Invalid initial state override field: ${key}`);
    }
  }
  return parsed;
}

function mergeInitialMaps(
  first: JsonObject | undefined,
  second: JsonObject | undefined,
): JsonObject | undefined {
  if (first === undefined) {
    return second;
  }
  if (second === undefined) {
    return first;
  }
  return { ...first, ...second };
}

function unwrapEnvelopeObject(record: JsonObject, outerInitial?: JsonObject): UnwrappedProposal {
  const envInitial = mergeInitialMaps(parseInitialField(record.initial), outerInitial);
  const envBatch = record.batch;
  if (typeof record.proposalPath === "string" && record.proposalPath.trim().length > 0) {
    return {
      ts: {
        proposalPath: record.proposalPath.trim(),
        ...(typeof record.cwd === "string" && { cwd: record.cwd }),
      },
      ...(envInitial !== undefined && { initial: envInitial }),
      ...(envBatch !== undefined && { batch: envBatch }),
    };
  }
  if (typeof record.typescript === "string" && record.typescript.trim().length > 0) {
    return {
      ts: {
        typescript: record.typescript,
        ...(typeof record.cwd === "string" && { cwd: record.cwd }),
      },
      ...(envInitial !== undefined && { initial: envInitial }),
      ...(envBatch !== undefined && { batch: envBatch }),
    };
  }
  let candidateRaw: JsonValue | undefined = record.template;
  if (typeof record.templateJson === "string") {
    candidateRaw = JSON.parse(record.templateJson);
  } else if (isJsonObjectValue(record.templateJson)) {
    candidateRaw = record.templateJson;
  }
  if (!isJsonObjectValue(candidateRaw)) {
    throw new Error("Expected a JSON object template inside proposal envelope");
  }
  return {
    candidate: candidateRaw,
    ...(envInitial !== undefined && { initial: envInitial }),
    ...(envBatch !== undefined && { batch: envBatch }),
  };
}

interface UnwrapProposalOptions {
  readonly rawProposalPath?: JsonValue | undefined;
  readonly rawTypescript?: JsonValue | undefined;
  readonly rawCwd?: JsonValue | undefined;
  readonly rawInitial?: JsonValue | undefined;
}

function unwrapProposalInput(
  rawProposal: JsonValue | undefined,
  options?: UnwrapProposalOptions,
): UnwrappedProposal {
  const outerInitial = parseInitialField(options?.rawInitial);
  if (typeof options?.rawProposalPath === "string" && options.rawProposalPath.trim().length > 0) {
    return {
      ts: {
        proposalPath: options.rawProposalPath.trim(),
        ...(typeof options.rawCwd === "string" && { cwd: options.rawCwd }),
      },
      ...(outerInitial !== undefined && { initial: outerInitial }),
    };
  }
  if (typeof options?.rawTypescript === "string" && options.rawTypescript.trim().length > 0) {
    return {
      ts: {
        typescript: options.rawTypescript,
        ...(typeof options.rawCwd === "string" && { cwd: options.rawCwd }),
      },
      ...(outerInitial !== undefined && { initial: outerInitial }),
    };
  }
  if (typeof rawProposal === "string" && isTsPathString(rawProposal)) {
    return {
      ts: { proposalPath: rawProposal.trim() },
      ...(outerInitial !== undefined && { initial: outerInitial }),
    };
  }
  let parsed: JsonValue | undefined = rawProposal;
  if (typeof rawProposal === "string") {
    parsed = JSON.parse(rawProposal);
  }
  if (!isJsonObjectValue(parsed)) {
    throw new Error("Expected a data-only child program or TypeScript proposal");
  }
  if (parsed[PROPOSAL_ENVELOPE_TAG] === PROPOSAL_ENVELOPE_VERSION) {
    return unwrapEnvelopeObject(parsed, outerInitial);
  }
  return { candidate: parsed, ...(outerInitial !== undefined && { initial: outerInitial }) };
}

function assertCompatibleOverrideKind(
  key: string,
  existing: JsonValue | undefined,
  next: JsonValue | undefined,
): void {
  if (existing === undefined || existing === null || next === undefined || next === null) {
    return;
  }
  if (Array.isArray(existing) !== Array.isArray(next) || typeof existing !== typeof next) {
    throw new Error(`Initial override for ${key} conflicts with declared state kind`);
  }
}

function mergeCandidateInitial(target: JsonObject, overrides: JsonObject): JsonObject {
  let baseInitial: JsonObject = {};
  if (isJsonObjectValue(target.initial)) {
    baseInitial = target.initial;
  }
  for (const [key, next] of Object.entries(overrides)) {
    assertCompatibleOverrideKind(key, baseInitial[key], next);
  }
  return { ...target, initial: { ...baseInitial, ...overrides } };
}

function applyInitialOverrides(candidate: JsonObject, overrides: JsonObject | undefined): JsonObject {
  if (overrides === undefined || Object.keys(overrides).length === 0) {
    return candidate;
  }
  if (isJsonObjectValue(candidate.source) && isJsonObjectValue(candidate.objective)) {
    return { ...candidate, source: mergeCandidateInitial(candidate.source, overrides) };
  }
  return mergeCandidateInitial(candidate, overrides);
}

export type { PrecompiledProposalInput, TsProposalDescriptor, UnwrapProposalOptions, UnwrappedProposal };
export { applyInitialOverrides, parseInitialField, unwrapProposalInput };
