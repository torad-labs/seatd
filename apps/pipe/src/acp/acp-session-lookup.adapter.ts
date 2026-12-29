import { codeOf, messageOf } from "@seatd/protocol/thrown-error";
import type { Environment } from "@seatd/protocol/variable-names";
import { claudeProjectFolderOf } from "./acp-args.policy.ts";
import { isExpectedFsError } from "./acp-error.policy.ts";
import {
  claudeConfigDirOf,
  claudeSessionRecordPathOf,
  claudeSessionsDirOf,
  claudeTranscriptPathOf,
} from "./acp-files.adapter.ts";
import { isJsonRecord, stringField } from "./acp-json.policy.ts";
import type { LiveSessionRecord } from "./acp-session-lookup.types.ts";
import { isLiveSessionRecord } from "./agy-mirror-ownership.adapter.ts";

/*
 * What the launcher asks of Claude's own files before it resumes or reports a session: whether a session has a
 * transcript with anything in it, and which session and working folder a live Claude or translator process says it is
 * running (including after an internal `EnterWorktree` relocation that Desktop never sent as `set_cwd`).
 */

async function existingDirectoryOf(path: string | undefined): Promise<string | undefined> {
  if (path === undefined || !path.startsWith("/")) {
    return undefined;
  }
  try {
    const stat = await Bun.file(path).stat();
    if (stat.isDirectory()) {
      return path;
    }
    return undefined;
  } catch (error: unknown) {
    if (isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Whether `sessionId` has a transcript that holds anything, in the project folder Claude Code keeps for `cwd`. */
async function hasTranscript(input: {
  readonly env: Environment;
  readonly cwd: string;
  readonly sessionId: string;
}): Promise<boolean> {
  const { env, cwd, sessionId } = input;
  const path = claudeTranscriptPathOf(claudeConfigDirOf(env), {
    projectSlug: claudeProjectFolderOf(cwd),
    sessionId,
  });
  if (path === undefined) {
    return false;
  }
  const file = Bun.file(path);
  return (await file.exists()) && file.size > 0;
}

/** Reads the session id and live working folder a Claude or translator process wrote to `<config>/sessions/<pid>.json`. */
async function sessionRecordOfPid(env: Environment, pid: number): Promise<LiveSessionRecord | undefined> {
  const path = claudeSessionRecordPathOf(claudeSessionsDirOf(claudeConfigDirOf(env)), pid);
  if (path === undefined) {
    return undefined;
  }
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(await file.text());
    if (!isJsonRecord(parsed)) {
      return undefined;
    }
    const sessionId = stringField(parsed, "sessionId");
    if (sessionId === undefined || sessionId.length === 0) {
      return undefined;
    }
    if (!(await isLiveSessionRecord(pid, stringField(parsed, "procStart")))) {
      return undefined;
    }
    const cwd = await existingDirectoryOf(stringField(parsed, "cwd"));
    return { sessionId, cwd };
  } catch (error: unknown) {
    if (error instanceof SyntaxError || codeOf(error) === "ENOENT") {
      return undefined;
    }
    process.stderr.write(`seatd-pipe: could not read session record ${path}: ${messageOf(error)}\n`);
    return undefined;
  }
}

export type { LiveSessionRecord } from "./acp-session-lookup.types.ts";
export { hasTranscript, sessionRecordOfPid };
