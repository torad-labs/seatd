import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import { permissionScopeOf } from "../acp/acp-permission-scope.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";

/*
 * Desktop's changes to the folders a Codex session works in: its working folder (`set_cwd`), one more folder
 * (`add_directory`) and the folders of a permissions write (`additionalDirectories`). Codex takes them with a turn, as
 * it takes a permission mode (`codex-turn.service.ts`), so each holds from the next turn on and needs no restart. Where
 * the transcript is stored does not move.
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
  state.cwd = folder;
  const relocated = wireObject([["transcript_relocated", false]]);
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

/**
 * Takes a permissions write that holds folders and no rule; false for any other, which is the caller's to refuse. The
 * write is Desktop's whole scope, so its folders replace those of the one before.
 */
function takePermissionFolders(state: CodexState, settings: JsonRecord): boolean {
  const scope = permissionScopeOf(settings, state.deps.home);
  if (scope === undefined || scope.allow.length + scope.ask.length + scope.deny.length > 0) {
    return false;
  }
  state.permissionFolders = scope.folders;
  return true;
}

export { addCodexDirectory, setCodexCwd, takePermissionFolders };
