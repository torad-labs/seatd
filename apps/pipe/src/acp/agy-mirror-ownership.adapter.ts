import { codeOf, messageOf } from "@seatd/protocol/thrown-error";
import { hostSignals, readProcStart } from "../composition/platform.ts";
import type { AcpSessionMapStore, JsonRecord } from "./acp.types.ts";
import { isJsonRecord, numberField, stringField } from "./acp-json.policy.ts";

/*
 * Resolves actively owned Desktop and mapped `agy` session ids from live `<config>/sessions/<pid>.json`
 * records, verifying process start time when available to avoid stale PID reuse blocking a conversation.
 */

const PID_FILE_PATTERN = /^\d+\.json$/u;
const ACP_MAP_PREFIX = "acp-map-";
const JSON_SUFFIX = ".json";

/**
 * Whether a `<pid>.json` session record may still be its process's: not once the host says no process has the pid,
 * nor once the pid's life has another start than the record's. Where the host cannot say, or the record carries no
 * start to compare, the record is kept as live: a session that may be in use is never taken for one that ended.
 */
async function isLiveSessionRecord(pid: number, expectedProcStart: string | undefined): Promise<boolean> {
  if (hostSignals().presenceOf({ pid }) === "gone") {
    return false;
  }
  if (expectedProcStart === undefined || expectedProcStart.length === 0) {
    return true;
  }
  const actualProcStart = await readProcStart(pid);
  return actualProcStart === undefined || actualProcStart === expectedProcStart;
}

/** The JSON object `path` holds; none, and nothing said, when it is gone or half written. */
async function readRecord(path: string, what: string): Promise<JsonRecord | undefined> {
  try {
    const parsed: unknown = await Bun.file(path).json();
    if (isJsonRecord(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError || codeOf(error) === "ENOENT")) {
      process.stderr.write(`[seatd-pipe --sync-agy] could not read ${what} ${path}: ${messageOf(error)}\n`);
    }
  }
  return undefined;
}

/** The files of `dir` that `pattern` matches; a fresh host has no sessions folder, and so none. */
async function namesIn(dir: string, pattern: string, what: string): Promise<readonly string[]> {
  try {
    return await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: dir, onlyFiles: true }));
  } catch (error: unknown) {
    const code = codeOf(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      process.stderr.write(`[seatd-pipe --sync-agy] could not scan ${what} ${dir}: ${messageOf(error)}\n`);
    }
    return [];
  }
}

async function collectOwnedFromRecord(
  filePath: string,
  sessionMap: AcpSessionMapStore,
  active: Set<string>,
): Promise<void> {
  const record = await readRecord(filePath, "session record");
  const pid = numberField(record, "pid");
  const sessionId = stringField(record, "sessionId");
  if (pid === undefined || sessionId === undefined || sessionId.length === 0) {
    return;
  }
  if (!(await isLiveSessionRecord(pid, stringField(record, "procStart")))) {
    return;
  }
  active.add(sessionId);
  const mapped = await sessionMap.read(sessionId);
  if (mapped !== undefined && mapped.agySessionId.length > 0) {
    active.add(mapped.agySessionId);
  }
}

/** Collects Desktop and mapped `agy` session ids actively owned by live `<pid>.json` session records. */
async function readActiveOwnedSessions(
  sessionsDir: string | undefined,
  sessionMap: AcpSessionMapStore,
): Promise<ReadonlySet<string>> {
  const active = new Set<string>();
  if (sessionsDir === undefined) {
    return active;
  }
  const records = (await namesIn(sessionsDir, "*.json", "sessions dir")).filter((name) =>
    PID_FILE_PATTERN.test(name),
  );
  await Promise.all(
    records.map((name) => collectOwnedFromRecord(`${sessionsDir}/${name}`, sessionMap, active)),
  );
  return active;
}

async function readMapEntry(
  sessionsDir: string,
  fileName: string,
): Promise<{ readonly claudeId: string; readonly agySessionId: string } | undefined> {
  const claudeId = fileName.slice(ACP_MAP_PREFIX.length, -JSON_SUFFIX.length);
  if (claudeId.length === 0) {
    return undefined;
  }
  const agySessionId = stringField(
    await readRecord(`${sessionsDir}/${fileName}`, "session map"),
    "agySessionId",
  );
  if (agySessionId === undefined || agySessionId.length === 0) {
    return undefined;
  }
  return { claudeId, agySessionId };
}

/**
 * Builds a persistent reverse map (`agySessionId -> claudeSessionId`) from `<config>/sessions/acp-map-*.json`
 * so closed or model-swapped Desktop sessions target their existing Claude transcript instead of duplicating it.
 */
async function readAgyToClaudeMap(sessionsDir: string | undefined): Promise<ReadonlyMap<string, string>> {
  const reverse = new Map<string, string>();
  if (sessionsDir === undefined) {
    return reverse;
  }
  const names = await namesIn(sessionsDir, `${ACP_MAP_PREFIX}*${JSON_SUFFIX}`, "session maps in");
  const rows = await Promise.all(names.map((name) => readMapEntry(sessionsDir, name)));
  for (const row of rows) {
    if (row !== undefined) {
      const existing = reverse.get(row.agySessionId);
      if (existing === undefined || existing === row.agySessionId) {
        reverse.set(row.agySessionId, row.claudeId);
      }
    }
  }
  return reverse;
}

export { isLiveSessionRecord, readActiveOwnedSessions, readAgyToClaudeMap };
