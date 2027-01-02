import { commandHook, settingsOf } from "./_acp-hooks-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

const LOGIN_HOOK = "/state/splice-login-hook.sh";
const OPENED = "Opened splice's accounts page in your browser, signed in. Nothing was sent to the model.";
const LOGIN_SETTINGS: JsonRecord = settingsOf([["UserPromptSubmit", [commandHook(LOGIN_HOOK)]]]);

function promptTexts(
  calls: readonly { readonly method: string; readonly params: JsonRecord }[],
): readonly string[] {
  return calls.filter((call) => call.method === "prompt").map((call) => JSON.stringify(call.params.prompt));
}

/** Splice's login hook: it blocks `/login` with its answer and lets every other prompt through. */
function spliceLoginHook(payload: JsonRecord): { readonly stdout: string } {
  if (stringField(payload, "prompt")?.startsWith("/login") !== true) {
    return { stdout: "" };
  }
  return { stdout: JSON.stringify({ decision: "block", reason: OPENED }) };
}

export { LOGIN_HOOK, LOGIN_SETTINGS, OPENED, promptTexts, spliceLoginHook };
