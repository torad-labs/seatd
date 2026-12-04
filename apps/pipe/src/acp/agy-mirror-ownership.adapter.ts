import { readProcStart } from "../composition/platform.ts";
import type { AcpSessionMapStore } from "./acp.types.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { isJsonRecord, numberField, stringField } from "./acp-json.policy.ts";

/*
 * Resolves actively owned Desktop and mapped `agy` session ids from live `<config>/sessions/<pid>.json`
 * records, verifying process start time when available to avoid stale PID reuse blocking a conversation.
 */

const PID_FILE_PATTERN = /^\d+\.json$/u;
const ACP_MAP_PREFIX = "acp-map-";
const JSON_SUFFIX = ".json";

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = errorCode(error);
    // ESRCH means the process exited; EPERM means another user owns a reused PID (never our own Desktop session).
    if (code === "ESRCH" || code === "EPERM") {
      return false;
    }
    throw error;
  }
}

async function isLiveSessionRecord(pid: number, expectedProcStart: string | undefined): Promise<boolean> {
  if (!isPidAlive(pid)) {
    return false;
  }
  if (expectedProcStart === undefined || expectedProcStart.length === 0) {
    return true;
  }
  const actualProcStart = await readProcStart(pid);
  return actualProcStart === undefined || actualProcStart === expectedProcStart;
}

async function collectOwnedFromRecord(
  filePath: string,
  sessionMap: AcpSessionMapStore,
  active: Set<string>,
): Promise<void> {
  const parsed: unknown = await Bun.file(filePath)
    .json()
    .catch((error: unknown) => {
      if (!(error instanceof SyntaxError || errorCode(error) === "ENOENT")) {
        process.stderr.write(
          `[seatd-pipe --sync-agy] could not read session record ${filePath}: ${describeError(error)}\n`,
        );
      }
    });
  if (!isJsonRecord(parsed)) {
    return;
  }
  const pid = numberField(parsed, "pid");
  const sessionId = stringField(parsed, "sessionId");
  if (pid === undefined || sessionId === undefined || sessionId.length === 0) {
    return;
  }
  if (!(await isLiveSessionRecord(pid, stringField(parsed, "procStart")))) {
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
  try {
    const entries: string[] = [];
    for await (const entry of new Bun.Glob("*.json").scan({ cwd: sessionsDir, onlyFiles: true })) {
      if (PID_FILE_PATTERN.test(entry)) {
        entries.push(`${sessionsDir}/${entry}`);
      }
    }
    await Promise.all(entries.map((path) => collectOwnedFromRecord(path, sessionMap, active)));
  } catch (error: unknown) {
    // Missing sessions dir is fine on a fresh host.
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      process.stderr.write(
        `[seatd-pipe --sync-agy] could not scan sessions dir ${sessionsDir}: ${describeError(error)}\n`,
      );
    }
  }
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
  const mapPath = `${sessionsDir}/${fileName}`;
  const parsed: unknown = await Bun.file(mapPath)
    .json()
    .catch((error: unknown) => {
      if (!(error instanceof SyntaxError || errorCode(error) === "ENOENT")) {
        process.stderr.write(
          `[seatd-pipe --sync-agy] could not read session map ${mapPath}: ${describeError(error)}\n`,
        );
      }
    });
  if (!isJsonRecord(parsed)) {
    return undefined;
  }
  const agySessionId = stringField(parsed, "agySessionId");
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
  try {
    const names: string[] = [];
    for await (const entry of new Bun.Glob(`${ACP_MAP_PREFIX}*${JSON_SUFFIX}`).scan({
      cwd: sessionsDir,
      onlyFiles: true,
    })) {
      names.push(entry);
    }
    const rows = await Promise.all(names.map((name) => readMapEntry(sessionsDir, name)));
    for (const row of rows) {
      if (row !== undefined) {
        const existing = reverse.get(row.agySessionId);
        if (existing === undefined || existing === row.agySessionId) {
          reverse.set(row.agySessionId, row.claudeId);
        }
      }
    }
  } catch (error: unknown) {
    // Missing sessions dir is fine on a fresh host.
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      process.stderr.write(
        `[seatd-pipe --sync-agy] could not scan session maps in ${sessionsDir}: ${describeError(error)}\n`,
      );
    }
  }
  return reverse;
}

export { isLiveSessionRecord, readActiveOwnedSessions, readAgyToClaudeMap };
