import type { ReviewFindingValidation, ValidateReviewFindingOptions } from "./review.types.ts";
import { isRecord, unwrapEnvelope } from "./review-envelope.policy.ts";

const MAX_FIELD_CHARS = 16_384;
const PLACEHOLDERS = new Set(["tbd", "todo", "n/a", "na", "none", "null", "undefined", "unknown"]);
const NO_CHANGE_PATTERNS = new Set([
  "no_change",
  "no change",
  "no change needed",
  "no change required",
  "none needed",
  "keep current",
]);

const MULTI_PROPOSAL_LIST = /(?:^|\n)\s*1[.)]\s+\S/u;
const SECOND_NUMBERED_ITEM = /(?:^|\n|\s)2[.)]\s+\S/u;
const TRAILING_PUNCTUATION = /[.!]+$/u;
const WHITESPACE_RUN = /\s+/gu;
const BULLET_LINE = /^[-*]\s+\S/u;
const TRAILING_SLASHES = /\/+$/u;
/** What follows a path when its last name goes on, so the text names a sibling: `test-dev` beside `test`. */
const NAME_CONTINUES = /^[-.]*[\p{L}\p{N}_]/u;

const FINDING_FIELDS = [
  "evidence",
  "cause",
  "strongestOtherCause",
  "proposedChange",
  "predictedResult",
] as const;

const BASE_FINDING_PROPERTIES: Readonly<Record<string, unknown>> = {
  evidence: {
    type: "string",
    description:
      "Concrete counts, failure buckets, metric values, tensor/norm checks, and file/run references from the inspected run.",
  },
  cause: {
    type: "string",
    description: "Primary mechanistic explanation supported by the cited evidence.",
  },
  strongestOtherCause: {
    type: "string",
    description:
      "Strongest credible competing explanation (including measurement or grader fault) and how evidence distinguishes it.",
  },
  proposedChange: {
    type: "string",
    description:
      "Exactly one concrete change to test next against the current parent on the same cases, or 'no_change' / 'No change needed'.",
  },
  predictedResult: {
    type: "string",
    description:
      "Falsifiable quantitative or behavioral prediction for the next round if this change is applied (or if kept unchanged).",
  },
};

function buildReviewFindingJsonSchema(verdictOptions?: readonly string[]): Readonly<Record<string, unknown>> {
  if (verdictOptions === undefined || verdictOptions.length === 0) {
    return {
      type: "object",
      additionalProperties: false,
      required: FINDING_FIELDS,
      properties: BASE_FINDING_PROPERTIES,
    };
  }
  return {
    type: "object",
    additionalProperties: false,
    required: [...FINDING_FIELDS, "verdict"],
    properties: {
      ...BASE_FINDING_PROPERTIES,
      verdict: {
        type: "string",
        enum: [...verdictOptions],
        description: "Required categorical gate verdict chosen from the allowed options.",
      },
    },
  };
}

function normalizeChangeToken(text: string): string {
  return text.trim().toLowerCase().replace(TRAILING_PUNCTUATION, "").replace(WHITESPACE_RUN, " ");
}

function isNoChangeProposal(proposedChange: string): boolean {
  return NO_CHANGE_PATTERNS.has(normalizeChangeToken(proposedChange));
}

function readCheckedField(
  record: Record<string, unknown>,
  fieldName: string,
): { readonly isValid: true; readonly text: string } | { readonly isValid: false; readonly detail: string } {
  const rawField = record[fieldName];
  if (typeof rawField !== "string") {
    return { isValid: false, detail: `missing or non-string field '${fieldName}'` };
  }
  const trimmed = rawField.trim();
  if (trimmed.length === 0 || trimmed.includes("\0") || trimmed.length > MAX_FIELD_CHARS) {
    return { isValid: false, detail: `invalid or out-of-bounds field '${fieldName}'` };
  }
  const normalized = normalizeChangeToken(trimmed);
  if (normalized.length === 0 || PLACEHOLDERS.has(normalized)) {
    return { isValid: false, detail: `field '${fieldName}' contains placeholder '${trimmed}'` };
  }
  return { isValid: true, text: trimmed };
}

function hasMultipleProposedChanges(proposedChange: string): boolean {
  if (MULTI_PROPOSAL_LIST.test(proposedChange) && SECOND_NUMBERED_ITEM.test(proposedChange)) {
    return true;
  }
  return (
    proposedChange
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => BULLET_LINE.test(line)).length > 1
  );
}

function namesPath(text: string, path: string): boolean {
  return text
    .split(path)
    .slice(1)
    .some((rest) => !NAME_CONTINUES.test(rest));
}

function containsSealedReference(
  fields: readonly string[],
  sealedPaths: readonly string[],
): string | undefined {
  for (const rawSealed of sealedPaths) {
    const trimmed = rawSealed.trim().replace(TRAILING_SLASHES, "");
    if (trimmed.length > 1 && fields.some((fieldText) => namesPath(fieldText, trimmed))) {
      return trimmed;
    }
  }
  return undefined;
}

type CoreFields = Record<(typeof FINDING_FIELDS)[number], string>;

function extractCoreFields(
  record: Record<string, unknown>,
):
  | { readonly isOk: true; readonly fields: Readonly<CoreFields> }
  | { readonly isOk: false; readonly detail: string } {
  const fields: CoreFields = {
    evidence: "",
    cause: "",
    strongestOtherCause: "",
    proposedChange: "",
    predictedResult: "",
  };
  for (const fieldName of FINDING_FIELDS) {
    const checked = readCheckedField(record, fieldName);
    if (!checked.isValid) {
      return { isOk: false, detail: checked.detail };
    }
    fields[fieldName] = checked.text;
  }
  return { isOk: true, fields };
}

function extractVerdict(
  record: Record<string, unknown>,
  verdictOptions: readonly string[] | undefined,
): { readonly isOk: true; readonly verdict: string } | { readonly isOk: false; readonly detail: string } {
  let rawVerdict = "";
  if (typeof record.verdict === "string") {
    rawVerdict = record.verdict.trim();
  }
  if (verdictOptions !== undefined && verdictOptions.length > 0 && !verdictOptions.includes(rawVerdict)) {
    return {
      isOk: false,
      detail: `verdict '${rawVerdict}' must be one of: ${verdictOptions.join(", ")}`,
    };
  }
  return { isOk: true, verdict: rawVerdict };
}

type PreconditionResult =
  | { readonly isOk: true; readonly record: Record<string, unknown> }
  | Exclude<ReviewFindingValidation, { readonly isOk: true }>;

function checkPreconditions(raw: unknown): PreconditionResult {
  const unwrapped = unwrapEnvelope(raw);
  if (unwrapped === undefined) {
    return { isOk: false, reason: "empty-output", detail: "reviewer produced empty output" };
  }
  if (!isRecord(unwrapped)) {
    return {
      isOk: false,
      reason: "invalid-finding",
      detail: "reviewer output did not contain a JSON finding object",
    };
  }
  if (typeof unwrapped.parseError === "string") {
    return {
      isOk: false,
      reason: "invalid-finding",
      detail: `malformed JSON in reviewer output: ${unwrapped.parseError}`,
    };
  }
  if (unwrapped.is_error === true) {
    let errorMessage = "agent reported error";
    if (typeof unwrapped.error === "string") {
      errorMessage = unwrapped.error;
    }
    return { isOk: false, reason: "claude-error", detail: errorMessage };
  }
  return { isOk: true, record: unwrapped };
}

function validateReviewFinding(
  raw: unknown,
  options?: ValidateReviewFindingOptions,
): ReviewFindingValidation {
  const checked = checkPreconditions(raw);
  if (!checked.isOk) {
    return checked;
  }
  const core = extractCoreFields(checked.record);
  if (!core.isOk) {
    return { isOk: false, reason: "invalid-finding", detail: core.detail };
  }
  const { fields } = core;
  const verdictCheck = extractVerdict(checked.record, options?.verdictOptions);
  if (!verdictCheck.isOk) {
    return { isOk: false, reason: "invalid-finding", detail: verdictCheck.detail };
  }
  if (hasMultipleProposedChanges(fields.proposedChange)) {
    return {
      isOk: false,
      reason: "multiple-changes-proposed",
      detail: "proposedChange must propose at most one change per round (or 'no_change')",
    };
  }
  const leakedPath = containsSealedReference(
    [...Object.values(fields), verdictCheck.verdict],
    options?.sealedPaths ?? [],
  );
  if (leakedPath !== undefined) {
    return {
      isOk: false,
      reason: "sealed-path-leak",
      detail: `finding referenced sealed path '${leakedPath}'`,
    };
  }
  return {
    isOk: true,
    finding: {
      ...fields,
      verdict: verdictCheck.verdict,
      isNoChange: isNoChangeProposal(fields.proposedChange),
    },
  };
}

export { buildReviewFindingJsonSchema, validateReviewFinding };
