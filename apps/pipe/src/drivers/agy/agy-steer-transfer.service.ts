import type { AgyHookRun } from "./agy-pipe.types.ts";

/** A single fresh user message can answer an already open root invocation.
 * Nothing here survives the call. Print has no addressable pending-input control.
 * The terminal owner handles grouped promotions through its own live editor. */
function steerAtOpenHook(hook: AgyHookRun | undefined, parts: readonly string[]): "answered" | "unavailable" {
  if (hook?.event !== "PreInvocation" || hook.root !== hook.conversation) {
    return "unavailable";
  }
  hook.answer({ injectSteps: [{ userMessage: parts.join("") }] });
  return "answered";
}

export { steerAtOpenHook };
