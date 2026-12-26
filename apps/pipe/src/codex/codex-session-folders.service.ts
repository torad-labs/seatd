import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { foldersAppliedReplyOf, unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { flagWriteOf } from "../acp/acp-flag-settings.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { warningFrame } from "../acp/acp-notifications.policy.ts";
import { leftOutNoticeOf, permissionsReadOf } from "../acp/acp-permission-scope.policy.ts";
import {
  appliedReplyOf,
  PERMISSIONS_REFUSAL,
  unenforcedRulesRefusalOf,
  withoutPermissionsRefusalOf,
} from "../acp/acp-refusal-names.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";

/*
 * Desktop's changes to the folders a Codex session works in: its working folder (`set_cwd`), one more folder
 * (`add_directory`) and the folders of a permissions write (`additionalDirectories`). Codex takes them with a turn, as
 * it takes a permission mode (`codex-turn.service.ts`), so each holds from the next turn on and needs no restart. A move
 * takes the transcript with it, where Desktop and the program a model switch starts next look for it.
 */

/** Answered as Claude Code answers it, with where the session is now or why it stayed (Desktop reads `status`). */
function setCodexCwd(state: CodexState, { requestId, request }: CodexAsked): void {
  const path = stringField(request, "path");
  if (path === undefined || path.length === 0) {
    state.deps.writeLine(controlError(requestId, "set_cwd: path must be a non-empty string"));
    return;
  }
  const folder = state.deps.realFolderOf(path);
  if (folder === undefined) {
    const message = `Couldn't find a directory at ${path}`;
    state.deps.writeLine(controlOk(requestId, { status: "rejected", reason: "not_found", message }));
    return;
  }
  const changed = folder !== state.cwd;
  if (changed) {
    try {
      state.deps.moveSession(state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId, folder);
    } catch (error: unknown) {
      state.deps.writeLine(controlError(requestId, `set_cwd: ${describeError(error)}`));
      return;
    }
  }
  state.cwd = folder;
  const relocated = wireObject([["transcript_relocated", changed]]);
  state.deps.writeLine(controlOk(requestId, { status: "ok", cwd: folder, changed, ...relocated }));
}

function addCodexDirectory(state: CodexState, { requestId, request }: CodexAsked): void {
  const path = stringField(request, "mount_path") ?? "";
  const folder = state.deps.realFolderOf(path);
  if (folder === undefined) {
    state.deps.writeLine(controlError(requestId, `add_directory: no folder at the absolute path "${path}"`));
    return;
  }
  state.addedFolders = [...state.addedFolders, folder];
  state.deps.writeLine(controlOk(requestId));
}

/** The kinds of a permissions write that Codex takes, and the one it can do without. */
const FOLDERS_KIND = "additionalDirectories";
const ALLOW_KIND = "allow";

function isEmptyList(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

/**
 * Takes the folders of a permissions write. The write is Desktop's whole scope, so they replace those of the one before,
 * and the rest of it, which Codex has no way to take, is not read. An `allow` rule Codex does not have only means it
 * asks more. Anything else limits what may run, and Desktop counts on it: it takes a success as the rule being in force,
 * and on an error leaves a mode that asks nothing. So such a write is answered with an error that names those kinds and
 * says the folders were applied, and the launcher keeps the write whole for the next program. A folder that cannot be
 * read is left out and the person is told of it. An effort beside them is applied by then.
 */
function applyCodexPermissions(state: CodexState, requestId: string, settings: JsonRecord): void {
  const { isTaken, notTaken: keys } = flagWriteOf(settings);
  const permissions = recordField(settings, "permissions");
  let folderWrite = settings;
  if (permissions !== undefined) {
    folderWrite = { permissions: { [FOLDERS_KIND]: permissions[FOLDERS_KIND] ?? [] } };
  }
  const read = permissionsReadOf(folderWrite, state.deps.home);
  if (read.kind === "refused") {
    let refusal = `${PERMISSIONS_REFUSAL} ${read.reason}`;
    if (isTaken) {
      refusal = withoutPermissionsRefusalOf({ keys, permissionsReason: read.reason });
    }
    state.deps.writeLine(unsupportedReplyOf(requestId, refusal));
    return;
  }
  state.permissionFolders = read.scope.folders;
  if (read.leftOut.length > 0) {
    const sessionId = state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
    state.deps.writeLine(warningFrame(sessionId, state.deps.uuid(), leftOutNoticeOf(read.leftOut)));
  }
  const unapplied = { keys, permissionKinds: read.leftOut.map(({ kind }) => kind) };
  const unenforced = Object.entries(permissions ?? {})
    .filter(([kind, value]) => kind !== FOLDERS_KIND && kind !== ALLOW_KIND && !isEmptyList(value))
    .map(([kind]) => kind);
  if (unenforced.length > 0) {
    const refusal = unenforcedRulesRefusalOf(unenforced, { agent: "Codex", unapplied });
    state.deps.writeLine(foldersAppliedReplyOf(requestId, refusal));
    return;
  }
  state.deps.writeLine(controlOk(requestId, appliedReplyOf(unapplied)));
}

export { addCodexDirectory, applyCodexPermissions, setCodexCwd };
