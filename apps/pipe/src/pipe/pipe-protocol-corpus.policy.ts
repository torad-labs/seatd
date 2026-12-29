import type { ProtocolDirection, RecordedProtocolLine } from "@seatd/protocol/pipe-recording";
import { isJsonRecord, recordField } from "../acp/acp-json.policy.ts";

/*
 * Pure corpus parser, protocol contract schema parser, and structural frame stream differ for Desktop Code <-> CLI
 * protocol conformance tests.
 */

interface ProtocolContract {
  readonly cliVersion: string;
  readonly initializeRequestFields: readonly string[];
  readonly initializeResponseFields: readonly string[];
  readonly appToCliControlRequests: readonly string[];
  readonly cliToAppFrames: readonly string[];
  readonly cliToAppControlRequests: readonly string[];
  readonly launchValueFlags: readonly string[];
  readonly launchBooleanFlags: readonly string[];
}

interface FrameDiff {
  readonly index: number;
  readonly expected: unknown;
  readonly actual: unknown;
}

const DEFAULT_VOLATILE_KEYS: ReadonlySet<string> = new Set([
  "uuid",
  "ts",
  "pid",
  "duration_ms",
  "duration_api_ms",
  "total_cost_usd",
  "parent_tool_use_id",
]);

function stringField(record: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
  const value = record?.[key];
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function stringListField(record: Readonly<Record<string, unknown>>, key: string): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new Error(`Protocol contract missing array field: ${key}`);
  }
  const result: string[] = [];
  for (const element of value) {
    if (typeof element !== "string") {
      throw new Error(`Protocol contract field ${key} must contain only strings`);
    }
    result.push(element);
  }
  return result;
}

/** Validates and parses `fixtures/desktop-cli-protocol/protocol-contract.json`. */
function parseProtocolContract(raw: unknown): ProtocolContract {
  if (!isJsonRecord(raw)) {
    throw new Error("Protocol contract must be a JSON object");
  }
  const cliVersion = stringField(raw, "cli_version");
  const launchFlags = recordField(raw, "launch_flags");
  if (cliVersion === undefined || launchFlags === undefined) {
    throw new Error("Protocol contract missing cli_version or launch_flags");
  }
  return {
    cliVersion,
    initializeRequestFields: stringListField(raw, "initialize_request_fields"),
    initializeResponseFields: stringListField(raw, "initialize_response_fields"),
    appToCliControlRequests: stringListField(raw, "app_to_cli_requests"),
    cliToAppFrames: stringListField(raw, "cli_to_app_frames"),
    cliToAppControlRequests: stringListField(raw, "cli_to_app_control_requests"),
    launchValueFlags: stringListField(launchFlags, "required_value"),
    launchBooleanFlags: stringListField(launchFlags, "required_flag"),
  };
}

function directionOf(raw: string | undefined): ProtocolDirection | undefined {
  if (raw === "app->cli" || raw === "cli->app") {
    return raw;
  }
  return undefined;
}

/** Parses an NDJSON recording emitted by `seatd-pipe --record <dir>`. */
function parseRecordedCorpus(jsonl: string): readonly RecordedProtocolLine[] {
  const records: RecordedProtocolLine[] = [];
  for (const rawLine of jsonl.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isJsonRecord(parsed)) {
        throw new Error("Recorded corpus line must be a JSON object");
      }
      const ts = stringField(parsed, "ts");
      const dir = directionOf(stringField(parsed, "dir"));
      const seat = stringField(parsed, "seat");
      if (ts === undefined || dir === undefined || seat === undefined) {
        throw new Error("Recorded corpus line missing required ts, dir, or seat metadata");
      }
      const hostSession = stringField(parsed, "hostSession");
      const cliSessionId = stringField(parsed, "cliSessionId");
      const raw = stringField(parsed, "raw");
      records.push({
        ts,
        dir,
        seat,
        ...(hostSession !== undefined && { hostSession }),
        ...(cliSessionId !== undefined && { cliSessionId }),
        ...("frame" in parsed && { frame: parsed.frame }),
        ...(raw !== undefined && { raw }),
      });
    }
  }
  return records;
}

/** Returns the contract key for a CLI->app frame (`system/<subtype>` for system frames, else `<type>`). */
function cliFrameKeyOf(frame: unknown): string | undefined {
  if (!isJsonRecord(frame)) {
    return undefined;
  }
  const type = stringField(frame, "type");
  if (type === "system") {
    const subtype = stringField(frame, "subtype");
    if (subtype !== undefined) {
      return `system/${subtype}`;
    }
  }
  return type;
}

function normalizeValue(value: unknown, volatileKeys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) {
    return value.map((element) => normalizeValue(element, volatileKeys));
  }
  if (!isJsonRecord(value)) {
    return value;
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort((left, right) => left.localeCompare(right))) {
    if (!volatileKeys.has(key)) {
      sorted[key] = normalizeValue(value[key], volatileKeys);
    }
  }
  return sorted;
}

/** Compares two ordered frame sequences, ignoring optional volatile fields, and returns every divergence. */
function diffFrameStreams(
  expected: readonly unknown[],
  actual: readonly unknown[],
  options?: { readonly volatileKeys?: ReadonlySet<string> },
): readonly FrameDiff[] {
  const volatileKeys = options?.volatileKeys ?? new Set<string>();
  const length = Math.max(expected.length, actual.length);
  const diffs: FrameDiff[] = [];
  for (let index = 0; index < length; index += 1) {
    const left = normalizeValue(expected[index], volatileKeys);
    const right = normalizeValue(actual[index], volatileKeys);
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      diffs.push({ index, expected: expected[index], actual: actual[index] });
    }
  }
  return diffs;
}

export type { FrameDiff, ProtocolContract };
export {
  cliFrameKeyOf,
  DEFAULT_VOLATILE_KEYS,
  diffFrameStreams,
  parseProtocolContract,
  parseRecordedCorpus,
  stringField,
};
