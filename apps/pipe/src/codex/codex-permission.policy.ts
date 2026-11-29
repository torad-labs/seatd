import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";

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

const SNAKE_JOINT = /_(?<letter>[a-z])/gu;

/**
 * The user's own workspace sandbox settings as a `sandboxPolicy` carries them, from the `sandbox_workspace_write`
 * table of Codex's effective config. A field that is absent or of another type is left out, which Codex reads as
 * its strict default.
 */
function workspaceSettingsOf(configured: JsonRecord | undefined): JsonRecord {
  if (configured === undefined) {
    return {};
  }
  const settings: [string, JsonValue][] = [];
  const roots = configured.writable_roots;
  if (Array.isArray(roots)) {
    settings.push(["writableRoots", roots.filter((root) => typeof root === "string")]);
  }
  // Codex's config names these in snake case and its protocol in camel case.
  for (const name of ["network_access", "exclude_tmpdir_env_var", "exclude_slash_tmp"]) {
    const value = configured[name];
    if (typeof value === "boolean") {
      settings.push([name.replace(SNAKE_JOINT, (_joint, letter: string) => letter.toUpperCase()), value]);
    }
  }
  return Object.fromEntries(settings);
}

/**
 * The `sandboxPolicy` a `turn/start` sends to move a thread to `mode`. A thread opens with the mode's name, which
 * lets Codex fill in the user's own workspace settings; an override names them itself, so a thread that returns to
 * the workspace sandbox is given `workspace`, the settings Codex reports as the user's, and the strict sandbox
 * when none are known.
 */
function sandboxPolicyOf(mode: CodexSandboxMode, workspace?: JsonRecord): JsonRecord {
  if (mode === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  if (mode === "read-only") {
    return { type: "readOnly" };
  }
  return { ...workspaceSettingsOf(workspace), type: "workspaceWrite" };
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
