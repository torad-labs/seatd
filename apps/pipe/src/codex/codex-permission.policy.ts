import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { arrayField } from "../acp/acp-json.policy.ts";

/*
 * What Desktop's permission mode means for a Codex thread: whether Codex asks before it acts, which sandbox its
 * commands run in, and whether an approval it asks for is answered without showing Desktop a prompt.
 *
 *   bypassPermissions  never asks, no sandbox, every approval accepted
 *   plan               read-only sandbox, every approval declined: a plan changes nothing
 *   dontAsk            workspace sandbox, every approval declined: nothing may wait on the user
 *   anything else      workspace sandbox, approvals go to Desktop
 *
 * The workspace sandbox lets commands write in the session's working folder and in each folder Desktop added to it.
 */

type CodexSandboxMode = "danger-full-access" | "read-only" | "workspace-write";

/** Where a thread works: its sandbox, its working folder, and the other folders its commands may write in. */
interface CodexPlace {
  readonly sandbox: CodexSandboxMode;
  readonly cwd: string;
  readonly folders: readonly string[];
}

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
 * table of Codex's effective config, with `folders` added to the ones they let commands write in. A field that is
 * absent or of another type is left out, which Codex reads as its strict default.
 */
function workspaceSettingsOf(configured: JsonRecord, folders: readonly string[]): JsonRecord {
  const settings: [string, JsonValue][] = [];
  const own = arrayField(configured, "writable_roots").filter((root) => typeof root === "string");
  const roots = new Set([...own, ...folders]);
  if (roots.size > 0) {
    settings.push(["writableRoots", [...roots]]);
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
 * The `sandboxPolicy` a `turn/start` sends to move a thread to `place`. A thread opens with the mode's name, which
 * lets Codex fill in the user's own workspace settings; an override names them itself, so a thread moved within or
 * back to the workspace sandbox is given `workspace`, the settings Codex reports as the user's, and the strict
 * sandbox when none are known.
 */
function sandboxPolicyOf(place: CodexPlace, workspace: JsonRecord = {}): JsonRecord {
  if (place.sandbox === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  if (place.sandbox === "read-only") {
    return { type: "readOnly" };
  }
  return { ...workspaceSettingsOf(workspace, place.folders), type: "workspaceWrite" };
}

/** Whether a thread at `from` needs a new `sandboxPolicy` to work at `to`: only the workspace sandbox names folders. */
function isSandboxMoved(from: CodexPlace, to: CodexPlace): boolean {
  if (from.sandbox !== to.sandbox) {
    return true;
  }
  return (
    to.sandbox === "workspace-write" &&
    (from.cwd !== to.cwd || from.folders.join("\n") !== to.folders.join("\n"))
  );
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

export type { CodexPlace };
export { approvalPolicyOf, isSandboxMoved, sandboxModeOf, sandboxPolicyOf, unpromptedDecisionOf };
