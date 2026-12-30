import { arrayField } from "../../acp/acp-json.policy.ts";
import { rootQuestion } from "./agy-direct-approval.policy.ts";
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
  const stop = hooks.stopRequest;
  if (
    stop?.hasAnswered === true &&
    run.root === run.conversation &&
    stop.root === run.root &&
    termination === "custom_hook"
  ) {
    stop.hasCooperativeEvidence = true;
  }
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
  if (hooks.stopRequest?.root === run.root && !hooks.stopRequest.hasAnswered) {
    hooks.stopRequest.hasAnswered = true;
    run.answer({ terminationBehavior: "terminate" });
    for (const key of hooks.stopRequest.requests.keys()) {
      hooks.observe({ kind: "terminationSent", id: key });
    }
  } else if (hooks.opportunity === undefined) {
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
  root: string | undefined,
  omitted: string[],
): "transferring" | "unavailable" {
  if (hooks.stopRequest !== undefined) {
    if (root !== hooks.stopRequest.root) {
      return "unavailable";
    }
    // Multiple requests for the same outstanding termination share
    // the owner result. Preserve the limitations of each caller's flags.
    if (!hooks.stopRequest.requests.has(id)) {
      hooks.stopRequest.requests.set(id, omitted);
    }
    return "transferring";
  }
  const requests = new Map([[id, omitted]]);
  const hook = hooks.opportunity;
  if (hook !== undefined) {
    if (root !== undefined && root !== "" && hook.root !== root) {
      return "unavailable";
    }
    hooks.opportunity = undefined;
    hooks.stopRequest = { requests, root: hook.root, hasAnswered: true };
    hook.answer({ terminationBehavior: "terminate" });
    hooks.observe({ kind: "terminationSent", id });
    return "transferring";
  }
  return interruptReview(hooks, requests, root);
}
function interruptReview(
  hooks: HookRoutes,
  requests: Map<string, string[]>,
  root: string | undefined,
): "transferring" | "unavailable" {
  const single = rootQuestion(hooks.replies);
  if (!single) {
    if (root !== undefined && root !== "") {
      hooks.stopRequest = { requests, root, hasAnswered: false };
      for (const [key, address] of hooks.replies) {
        if (address.run.root === root && address.run.conversation === root) {
          hooks.replies.delete(key);
          hooks.tasks.retireLaunch(address.run);
          hooks.observe({ kind: "withdrawn", id: key });
          address.run.answer({ decision: "deny", reason: "Desktop requested a stop on this turn." });
        }
      }
      return "transferring";
    }
    return "unavailable";
  }
  const [request, { run }] = single;
  if (root !== undefined && root !== "" && run.root !== root) {
    return "unavailable";
  }
  hooks.stopRequest = { requests, root: run.root, hasAnswered: false };
  hooks.replies.delete(request);
  hooks.observe({ kind: "withdrawn", id: request });
  run.answer({ decision: "deny", reason: "Desktop requested a stop on this turn." });
  return "transferring";
}

export { childOpportunity, interrupt, observeStop, rootOpportunity, withInstructions };
