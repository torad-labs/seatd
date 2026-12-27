import type { ProtocolDirection, RecordedProtocolLine } from "@seatd/protocol/pipe-recording";

/*
 * Pure corpus parser, protocol contract schema parser, CLI version comparator, and structural frame
 * stream differ for Desktop Code <-> CLI protocol conformance tests (docs/architecture.md section 7).
 */

interface ProtocolContract {
  readonly desktopVersion: string;
  readonly cliVersion: string;
  readonly initializeRequestFields: readonly string[];
  readonly initializeResponseFields: readonly string[];
  readonly appToCliControlRequests: readonly string[];
  readonly cliToAppFrames: readonly string[];
  readonly cliToAppControlRequests: readonly string[];
  readonly mcpServers: Readonly<Record<string, readonly string[]>>;
  readonly launchValueFlags?: readonly string[];
  readonly launchBooleanFlags?: readonly string[];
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

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
  const value = record?.[key];
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function recordField(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): Readonly<Record<string, unknown>> | undefined {
  const value = record?.[key];
  if (isRecord(value)) {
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
  if (!isRecord(raw)) {
    throw new Error("Protocol contract must be a JSON object");
  }
  const desktopVersion = stringField(raw, "desktop_version");
  const cliVersion = stringField(raw, "cli_version");
  const rawServers = recordField(raw, "mcp_servers");
  if (desktopVersion === undefined || cliVersion === undefined || rawServers === undefined) {
    throw new Error("Protocol contract missing desktop_version, cli_version, or mcp_servers");
  }
  const mcpServers: Record<string, readonly string[]> = {};
  for (const key of Object.keys(rawServers)) {
    mcpServers[key] = stringListField(rawServers, key);
  }
  const rawLaunchFlags = recordField(raw, "launch_flags");
  let launchValueFlags: readonly string[] = [];
  let launchBooleanFlags: readonly string[] = [];
  if (rawLaunchFlags !== undefined) {
    launchValueFlags = stringListField(rawLaunchFlags, "required_value");
    launchBooleanFlags = stringListField(rawLaunchFlags, "required_flag");
  }
  return {
    desktopVersion,
    cliVersion,
    initializeRequestFields: stringListField(raw, "initialize_request_fields"),
    initializeResponseFields: stringListField(raw, "initialize_response_fields"),
    appToCliControlRequests: stringListField(raw, "app_to_cli_requests"),
    cliToAppFrames: stringListField(raw, "cli_to_app_frames"),
    cliToAppControlRequests: stringListField(raw, "cli_to_app_control_requests"),
    mcpServers,
    launchValueFlags,
    launchBooleanFlags,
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
      if (!isRecord(parsed)) {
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
  if (!isRecord(frame)) {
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

/** Compares dotted numeric versions (`a > b` -> 1, `a < b` -> -1, equal -> 0). */
function compareVersions(left: string, right: string): -1 | 0 | 1 {
  const leftParts = left.split(".").map((part) => Number.parseInt(part, 10));
  const rightParts = right.split(".").map((part) => Number.parseInt(part, 10));
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const a = leftParts[index] ?? 0;
    const b = rightParts[index] ?? 0;
    if (Number.isNaN(a) || Number.isNaN(b)) {
      return 0;
    }
    if (a > b) {
      return 1;
    }
    if (a < b) {
      return -1;
    }
  }
  return 0;
}

function normalizeValue(value: unknown, volatileKeys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) {
    return value.map((element) => normalizeValue(element, volatileKeys));
  }
  if (!isRecord(value)) {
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
  compareVersions,
  DEFAULT_VOLATILE_KEYS,
  diffFrameStreams,
  isRecord,
  parseProtocolContract,
  parseRecordedCorpus,
  recordField,
  stringField,
};
