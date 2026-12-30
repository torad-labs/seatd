import { arrayField } from "../../acp/acp-json.policy.ts";
import type { HookRoutes } from "./agy-direct-hook.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { systemStepsOf } from "./agy-pipe-context.policy.ts";

/** A root PreInvocation is a short-lived reply address. The caller holds all unsent text. */
const REPLY_WINDOW_MS = 250;
function withInstructions(hooks: HookRoutes, run: AgyHookRun): AgyHookRun {
  if (run.event === "PreInvocation" && run.conversation === run.root && hooks.instructions) {
    const prefix = systemStepsOf("Session instructions from Claude Desktop", hooks.instructions);
    const original = run;
    return {
      ...run,
      answer: (reply: Parameters<AgyHookRun["answer"]>[0]): void => {
        if (reply.terminationBehavior !== undefined) {
          original.answer(reply);
          return;
        }
        hooks.instructions = "";
        original.answer({ ...reply, injectSteps: [...prefix, ...arrayField(reply, "injectSteps")] });
      },
    };
  }

  return run;
}
function observeStop(hooks: HookRoutes, run: AgyHookRun, id: string): void {
  const termination = run.termination ?? "absent";
  hooks.observe({
    kind: "stopHook",
    id,
    scope: run.event,
    termination,
    isIdle: run.isIdle,
    ...(run.step !== undefined && { step: run.step }),
  });
  run.answer({ decision: "" });
}
function childOpportunity(hooks: HookRoutes, run: AgyHookRun): void {
  if (hooks.children.has(run.conversation)) {
    run.answer({});
    return;
  }
  hooks.children.set(run.conversation, run);
  const release = (): void => {
    if (hooks.children.get(run.conversation) === run) {
      hooks.children.delete(run.conversation);
      run.answer({});
    }
  };
  const timer = setTimeout(release, REPLY_WINDOW_MS);
  const expire = (): void => {
    clearTimeout(timer);
    if (hooks.children.get(run.conversation) === run) {
      hooks.children.delete(run.conversation);
    }
  };
  run.gone.then(expire, expire);
}
function rootOpportunity(hooks: HookRoutes, run: AgyHookRun, id: string): void {
  if (hooks.opportunity === undefined) {
    hooks.opportunity = run;
    const release = (): void => {
      if (hooks.opportunity === run) {
        hooks.opportunity = undefined;
        run.answer({});
      }
    };
    const timer = setTimeout(release, REPLY_WINDOW_MS);
    const expire = (): void => {
      clearTimeout(timer);
      if (hooks.opportunity === run) {
        hooks.opportunity = undefined;
      }
    };
    run.gone.then(expire, expire);
    hooks.observe({ kind: "opportunity", id, scope: run.event });
  } else {
    run.answer({});
  }
}

function interrupt(
  hooks: HookRoutes,
  id: string,
  { root, inputStep }: { root: string | undefined; inputStep: number | undefined },
  omitted: string[],
): "transferring" | "unavailable" {
  const hook = hooks.opportunity;
  if (!hook || (root !== undefined && root !== "" && hook.root !== root)) {
    return "unavailable";
  }
  hooks.opportunity = undefined;
  hook.answer({ terminationBehavior: "terminate" });
  hooks.stopReplies.set(id, { root: hook.root, step: hook.step ?? inputStep, omitted });
  hooks.observe({ kind: "terminationSent", id });
  return "transferring";
}

export { childOpportunity, interrupt, observeStop, rootOpportunity, withInstructions };
