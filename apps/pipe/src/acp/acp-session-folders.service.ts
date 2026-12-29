import type { JsonRecord } from "./acp.types.ts";
import { atChangeBoundary } from "./acp-change-boundary.service.ts";
import { CLOSED_BEFORE_ANSWER } from "./acp-control.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { rediscoverSkills } from "./acp-session-commands.service.ts";
import { loadClaudeMemory } from "./acp-session-context.service.ts";
import { untilNoOpen } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { addPlace, moveWorkPlace, startSettingsOf } from "./acp-session-places.service.ts";

/*
 * The person gives the session one more folder (`add_directory`) or moves it to another (`set_cwd`). `agy` takes its
 * folders only as it starts, so the next message goes on with the conversation in an `agy` started with them, and what
 * runs in the background keeps running (`AgyConnection.configure`).
 *
 * A move takes with it what belongs to the folder a session works in: what it may touch without asking, Claude's memory
 * and skills of that project, and its transcript, which Desktop looks for there. The settings hooks stay those of the
 * folder it was launched in, as `CLAUDE_PROJECT_DIR` says. A folder the person does not trust yet is answered
 * `needs_trust`: Desktop asks them, and asks again with what they said.
 */

interface Asked {
  readonly requestId: string;
  readonly request: JsonRecord;
}

/** A control or an invisible character: a path that has one is not the path the person reads. */
const HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}]/u;

/** What a request says in `field`, or undefined, answered, when it says nothing there. */
function askedPathOf(
  state: AcpSessionState,
  { requestId, request }: Asked,
  field: string,
): string | undefined {
  const path = stringField(request, field);
  if (path === undefined || path.trim().length === 0) {
    const name = stringField(request, "subtype") ?? "";
    state.deps.writeLine(controlError(requestId, `${name}: ${field} must be a non-empty string`));
    return undefined;
  }
  return path;
}

/**
 * Validate now. Desktop gets its answer when the change actually runs: at once on an idle connection, before the
 * next action as usual, and otherwise once the work running ends, with the messages sent after it waiting until
 * then (`atChangeBoundary`), so none of them runs in the folders the person moved away from.
 */
async function atFolderBoundary(
  state: AcpSessionState,
  asked: Asked,
  apply: () => Promise<JsonRecord> | undefined,
  destination?: string,
): Promise<void> {
  await untilNoOpen(state);
  const { live } = state;
  const commit = async (): Promise<void> => {
    try {
      if (state.isClosed || state.live !== live) {
        throw new Error(CLOSED_BEFORE_ANSWER);
      }
      const reply = await apply();
      state.deps.writeLine(controlOk(asked.requestId, reply));
    } catch (error: unknown) {
      const name = stringField(asked.request, "subtype") ?? "";
      state.deps.writeLine(controlError(asked.requestId, `${name}: ${describeError(error)}`));
    }
  };
  if (live?.connection.atIdle === undefined) {
    await commit();
    return;
  }
  if (destination !== undefined) {
    live.pendingCwd = destination;
  }
  let started: Promise<void> | undefined;
  let label = `move to ${destination}`;
  if (destination === undefined) {
    label = `add folder ${stringField(asked.request, "mount_path")}`;
  }
  atChangeBoundary(state, live, {
    label,
    requestId: asked.requestId,
    apply: (): void => {
      if (live.pendingCwd === destination) {
        live.pendingCwd = undefined;
      }
      started = commit();
      if (destination !== undefined) {
        live.folderReady = started;
      }
    },
    cancel: (): void =>
      state.deps.writeLine(
        controlError(asked.requestId, "Folder change cancelled. The current folders were kept."),
      ),
  });
  await started;
}

async function addDirectory(state: AcpSessionState, asked: Asked): Promise<void> {
  const { requestId } = asked;
  const path = askedPathOf(state, asked, "mount_path");
  if (path === undefined) {
    return;
  }
  const folder = await state.deps.workFolders.find(path, state.live?.pendingCwd ?? state.cwd);
  if (folder === undefined) {
    state.deps.writeLine(controlError(requestId, `add_directory: no folder is at ${JSON.stringify(path)}`));
    return;
  }
  await atFolderBoundary(state, asked, (): undefined => {
    if (!state.addedFolders.includes(folder)) {
      addPlace(state, folder);
      state.live?.connection.configure(startSettingsOf(state));
    }
  });
}

function rejectedMove(reason: "not_found" | "unsafe_path", message: string): JsonRecord {
  return { status: "rejected", reason, message };
}

function movedTo(folder: string, isChanged: boolean): JsonRecord {
  return wireObject([
    ["status", "ok"],
    ["cwd", folder],
    ["changed", isChanged],
    ["transcript_relocated", isChanged],
  ]);
}

/** Whether the person said, asked by Desktop about this very folder, that they trust it. */
function isTrustGiven(request: JsonRecord, folder: string): boolean {
  return request.trust_accepted === true && request.trusted_directory === folder;
}

/** What becomes of a move to `path`, as Desktop is answered. */
async function destinationOf(
  state: AcpSessionState,
  path: string,
  request: JsonRecord,
): Promise<JsonRecord | string> {
  if (HIDDEN_CHARACTER.test(path)) {
    return rejectedMove("unsafe_path", "The path has a character that cannot be seen; type it again.");
  }
  const { workFolders } = state.deps;
  const folder = await workFolders.find(path, state.live?.pendingCwd ?? state.cwd);
  if (folder === undefined) {
    return rejectedMove("not_found", `There is no folder at ${path}.`);
  }
  if (folder === state.cwd && state.live?.pendingCwd === undefined) {
    return movedTo(folder, false);
  }
  if (!(isTrustGiven(request, folder) || (await workFolders.isTrusted(folder)))) {
    return { status: "needs_trust", directory: folder };
  }
  return folder;
}

async function moveTo(state: AcpSessionState, folder: string): Promise<JsonRecord> {
  const { workFolders } = state.deps;
  if (folder === state.cwd) {
    return movedTo(folder, false);
  }
  const sessionId = state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  workFolders.moveSession(sessionId, folder);
  moveWorkPlace(state, folder);
  state.live?.connection.configure(startSettingsOf(state));
  state.context.claudeMemory = undefined;
  await state.sessionRecord.identify({ sessionId });
  // Multiple staged moves can run at this idle boundary. Only load context from the final place.
  if (state.cwd !== folder) {
    return movedTo(folder, true);
  }
  await loadClaudeMemory(state);
  await rediscoverSkills(state).catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not read the skills of ${folder}: ${describeError(error)}`);
  });
  return movedTo(folder, true);
}

async function moveSession(state: AcpSessionState, asked: Asked): Promise<void> {
  const path = askedPathOf(state, asked, "path");
  if (path === undefined) {
    return;
  }
  let reply: JsonRecord;
  try {
    const destination = await destinationOf(state, path, asked.request);
    if (typeof destination === "string") {
      await atFolderBoundary(state, asked, () => moveTo(state, destination), destination);
      return;
    }
    reply = destination;
  } catch (error: unknown) {
    state.deps.writeLine(controlError(asked.requestId, `set_cwd: ${describeError(error)}`));
    return;
  }
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(asked.requestId, reply));
  }
}

export { addDirectory, moveSession };
