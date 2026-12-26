import type { JsonRecord } from "../acp/acp.types.ts";
import { codexDeveloperInstructionsOf } from "../acp/acp-guidance.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexConnection, CodexState } from "./codex.types.ts";
import { wantedMcpOf } from "./codex-mcp-servers.policy.ts";
import { approvalPolicyOf, type CodexPlace, sandboxModeOf } from "./codex-permission.policy.ts";

/** Resumes the session's thread in the Codex just started, or starts one when there is none it can resume. */
async function openCodexThread(
  state: CodexState,
  connection: CodexConnection,
  options: { readonly model: string | undefined; readonly resumeThreadId: string | undefined },
): Promise<{
  readonly threadId: string | undefined;
  readonly isResumed: boolean;
  readonly error: string | undefined;
  readonly place: CodexPlace;
}> {
  const place: CodexPlace = { sandbox: sandboxModeOf(state.permissionMode), cwd: state.cwd, folders: [] };
  const developerInstructions = codexDeveloperInstructionsOf({
    desktopGuidance: state.desktopGuidance,
    sdkServerNames: wantedMcpOf(state).sdkNames,
    gatewayModelsNote: state.gatewayModelsNote,
  });
  const common: JsonRecord = {
    cwd: place.cwd,
    model: options.model,
    approvalPolicy: approvalPolicyOf(state.permissionMode),
    sandbox: place.sandbox,
    ...(developerInstructions !== undefined && { developerInstructions }),
  };
  if (options.resumeThreadId !== undefined) {
    const resumed = await connection.request("thread/resume", {
      ...common,
      threadId: options.resumeThreadId,
    });
    if (resumed.kind === "result") {
      const id = stringField(recordField(resumed.result, "thread"), "id") ?? options.resumeThreadId;
      return { threadId: id, isResumed: true, error: undefined, place };
    }
  }
  const started = await connection.request("thread/start", common);
  if (started.kind !== "result") {
    let reason = "codex failed to start thread";
    if (started.kind === "refused") {
      reason = started.message;
    }
    return { threadId: undefined, isResumed: false, error: reason, place };
  }
  return {
    threadId: stringField(recordField(started.result, "thread"), "id"),
    isResumed: false,
    error: undefined,
    place,
  };
}

export { openCodexThread };
