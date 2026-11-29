import type { JsonRecord } from "../acp/acp.types.ts";

/*
 * What Desktop's permission mode means for a Codex thread: whether Codex asks before it acts, which sandbox its
 * commands run in, and whether an approval it asks for is answered without showing Desktop a prompt.
 *
 *   bypassPermissions  never asks, no sandbox, every approval accepted
 *   plan               read-only sandbox, every approval declined: a plan changes nothing
 *   dontAsk            workspace sandbox, every approval declined: nothing may wait on the user
 *   anything else      workspace sandbox, approvals go to Desktop
 */

type CodexSandboxMode = "danger-full-access" | "read-only" | "workspace-write";

const BYPASS_MODE = "bypassPermissions";
const PLAN_MODE = "plan";
const DONT_ASK_MODE = "dontAsk";

function approvalPolicyOf(permissionMode: string): "never" | "on-request" {
  if (permissionMode === BYPASS_MODE) {
    return "never";
  }
  return "on-request";
}

function sandboxModeOf(permissionMode: string): CodexSandboxMode {
  if (permissionMode === BYPASS_MODE) {
    return "danger-full-access";
  }
  if (permissionMode === PLAN_MODE) {
    return "read-only";
  }
  return "workspace-write";
}

/**
 * The `sandboxPolicy` a `turn/start` sends to move a thread to `mode`. A thread opens with the mode's name, which
 * lets Codex fill in the user's own workspace settings; this override names no extra writable roots and no network,
 * so a thread that returns to the workspace sandbox gets the strict one.
 */
function sandboxPolicyOf(mode: CodexSandboxMode): JsonRecord {
  if (mode === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  if (mode === "read-only") {
    return { type: "readOnly" };
  }
  return { type: "workspaceWrite" };
}

/** How an approval Codex asks for is answered without Desktop, or undefined when Desktop is asked. */
function unpromptedDecisionOf(permissionMode: string): "accept" | "decline" | undefined {
  if (permissionMode === BYPASS_MODE) {
    return "accept";
  }
  if (permissionMode === PLAN_MODE || permissionMode === DONT_ASK_MODE) {
    return "decline";
  }
  return undefined;
}

export type { CodexSandboxMode };
export { approvalPolicyOf, sandboxModeOf, sandboxPolicyOf, unpromptedDecisionOf };
