import type { JsonRecord } from "../acp/acp.types.ts";
import { codexDeveloperInstructionsOf } from "../acp/acp-guidance.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexConnection, CodexState } from "./codex.types.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";
import { approvalPolicyOf, type CodexPlace, sandboxModeOf } from "./codex-permission.policy.ts";

/** The thread a Codex opens the session on, if any: its own, or the one of the session it forks, which it copies. */
interface EarlierThread {
  readonly threadId: string;
  readonly isForked: boolean;
}

function openEarlier(
  connection: CodexConnection,
  { threadId, isForked }: EarlierThread,
  common: JsonRecord,
): Promise<CodexAnswer> {
  if (isForked) {
    return connection.request("thread/fork", { ...common, threadId });
  }
  return connection.request("thread/resume", { ...common, threadId });
}

/** Opens the session on `earlier` in the Codex just started, or starts a thread when there is none it can open. */
async function openCodexThread(
  state: CodexState,
  connection: CodexConnection,
  options: {
    readonly model: string | undefined;
    readonly earlier: EarlierThread | undefined;
    /** Desktop's own servers, as Codex calls them. */
    readonly desktopServers: readonly string[];
  },
): Promise<{
  readonly threadId: string | undefined;
  readonly isResumed: boolean;
  readonly error: string | undefined;
  readonly place: CodexPlace;
}> {
  const place: CodexPlace = { sandbox: sandboxModeOf(state.permissionMode), cwd: state.cwd, folders: [] };
  const developerInstructions = codexDeveloperInstructionsOf({
    desktopGuidance: state.desktopGuidance,
    sdkServerNames: options.desktopServers,
    gatewayModelsNote: state.gatewayModelsNote,
  });
  const common: JsonRecord = {
    cwd: place.cwd,
    model: options.model,
    approvalPolicy: approvalPolicyOf(state.permissionMode),
    sandbox: place.sandbox,
    ...(developerInstructions !== undefined && { developerInstructions }),
  };
  if (options.earlier !== undefined) {
    const resumed = await openEarlier(connection, options.earlier, common);
    if (resumed.kind === "result") {
      const id = stringField(recordField(resumed.result, "thread"), "id") ?? options.earlier.threadId;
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

export type { EarlierThread };
export { openCodexThread };
