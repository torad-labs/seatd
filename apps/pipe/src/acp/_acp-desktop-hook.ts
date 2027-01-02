import type { LineStream } from "./_acp-fake.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/* Desktop's side of its own PreToolUse hook in tests: what it registers in `initialize`, and how it answers a call. */

/** What Desktop's PreToolUse hook answers of a call, given what the hook reads of it. */
type HookAnswer = (input: JsonRecord) => JsonRecord;

/** The `hooks` of Desktop's `initialize`: one hook for every tool Desktop serves. */
const DESKTOP_HOOKS: JsonRecord = wireObject([
  ["PreToolUse", [{ matcher: "mcp__.*", hookCallbackIds: ["hook_0"] }]],
]);

const ASK_REASON = "Claude wants to start another session in /elsewhere.";

function hookDecision(permissionDecision: string, reason: string, updatedInput?: JsonRecord): JsonRecord {
  return {
    hookSpecificOutput: wireObject([
      ["hookEventName", "PreToolUse"],
      ["permissionDecision", permissionDecision],
      ["permissionDecisionReason", reason],
      ["updatedInput", updatedInput],
    ]),
  };
}

/** The hook wants the person asked, as Desktop's does of a session started in another folder. */
const asksThePerson: HookAnswer = () => hookDecision("ask", ASK_REASON);

/** Answers `line` on the session's input as Desktop does, when it is a hook call. */
function playHook(stdin: Pick<LineStream, "push">, line: JsonRecord, hook: HookAnswer): void {
  const request = recordField(line, "request");
  if (request?.subtype !== "hook_callback") {
    return;
  }
  stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", line.request_id],
      ["response", hook(recordField(request, "input") ?? {})],
    ]),
  });
}

export type { HookAnswer };
export { ASK_REASON, asksThePerson, DESKTOP_HOOKS, hookDecision, playHook };
