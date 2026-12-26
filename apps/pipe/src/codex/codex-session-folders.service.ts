import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { foldersAppliedReplyOf, unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { permissionScopeOf, permissionsRefusalOf } from "../acp/acp-permission-scope.policy.ts";
import { unenforcedRulesRefusalOf } from "../acp/acp-refusal-names.policy.ts";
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
 * says the folders were applied, and the launcher keeps the write whole for the next program.
 */
function applyCodexPermissions(state: CodexState, requestId: string, settings: JsonRecord): void {
  const permissions = recordField(settings, "permissions");
  let folderWrite = settings;
  if (permissions !== undefined) {
    const folders = permissions[FOLDERS_KIND] ?? [];
    folderWrite = { ...settings, permissions: { [FOLDERS_KIND]: folders } };
  }
  const scope = permissionScopeOf(folderWrite, state.deps.home);
  if (scope === undefined) {
    const refusal = permissionsRefusalOf(folderWrite, state.deps.home);
    state.deps.writeLine(unsupportedReplyOf(requestId, refusal));
    return;
  }
  state.permissionFolders = scope.folders;
  const unenforced = Object.entries(permissions ?? {}).filter(
    ([kind, value]) => kind !== FOLDERS_KIND && kind !== ALLOW_KIND && !isEmptyList(value),
  );
  if (unenforced.length > 0) {
    const kinds = unenforced.map(([kind]) => kind);
    state.deps.writeLine(foldersAppliedReplyOf(requestId, unenforcedRulesRefusalOf(kinds, "Codex")));
    return;
  }
  state.deps.writeLine(controlOk(requestId));
}

export { addCodexDirectory, applyCodexPermissions, setCodexCwd };
