const FENCED_JSON = /```(?:json)?\s*(?<jsonBody>[\s\S]*?)```/iu;

function isRecord(candidate: unknown): candidate is Record<string, unknown> {
  return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);
}

function parseSlicedJson(trimmed: string, directDetail: string): unknown {
  const firstBracket = trimmed.indexOf("[");
  const lastBracket = trimmed.lastIndexOf("]");
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  let fallbackDetail = directDetail;
  if (firstBracket >= 0 && lastBracket > firstBracket && (firstBrace < 0 || firstBracket < firstBrace)) {
    try {
      return JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
    } catch (bracketError) {
      fallbackDetail = `${directDetail}; ${String(bracketError)}`;
    }
  }
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch (sliceError) {
      return { parseError: String(sliceError), directError: fallbackDetail };
    }
  }
  return undefined;
}

function tryParseJson(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch (directError) {
    const fencedBody = FENCED_JSON.exec(trimmed)?.groups?.jsonBody;
    if (fencedBody !== undefined) {
      try {
        return JSON.parse(fencedBody.trim());
      } catch (fencedError) {
        return { parseError: String(fencedError), directError: String(directError) };
      }
    }
    return parseSlicedJson(trimmed, String(directError));
  }
}

function pickLastResultFromArray(entries: readonly unknown[]): unknown {
  let fallbackRecord: Record<string, unknown> | undefined;
  for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
    const entry = entries[idx];
    if (isRecord(entry)) {
      if (fallbackRecord === undefined) {
        fallbackRecord = entry;
      }
      if (
        entry.type === "result" ||
        entry.is_error === true ||
        isRecord(entry.structured_output) ||
        entry.result !== undefined ||
        typeof entry.evidence === "string"
      ) {
        return entry;
      }
    }
  }
  return fallbackRecord;
}

function unwrapEnvelope(raw: unknown): unknown {
  let candidate: unknown = raw;
  if (typeof candidate === "string") {
    candidate = tryParseJson(candidate);
  }
  if (Array.isArray(candidate)) {
    const picked = pickLastResultFromArray(candidate);
    if (picked === undefined) {
      return undefined;
    }
    return unwrapEnvelope(picked);
  }
  if (!isRecord(candidate)) {
    return candidate;
  }
  for (const wrapperKey of ["structured_output", "structuredOutput", "finding"] as const) {
    if (isRecord(candidate[wrapperKey])) {
      return candidate[wrapperKey];
    }
  }
  if (typeof candidate.result === "string" || isRecord(candidate.result) || Array.isArray(candidate.result)) {
    return unwrapEnvelope(candidate.result);
  }
  return candidate;
}

export { isRecord, unwrapEnvelope };
