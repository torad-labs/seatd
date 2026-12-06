import type { SubagentWatcher, SubagentWatchPort } from "./acp.types.ts";

type SubagentWatchInput = Parameters<SubagentWatchPort["watch"]>[0];

/*
 * What watches a subagent where `agy`'s files are not read (`acp-subagent-watch.adapter.ts`): it finds nothing, and says
 * so once, at the discovery timeout, unless a name came first. It stays bound to its spawn after that, as the real
 * watcher does, since the subagent may still be running.
 */

function idleWatcher(input: SubagentWatchInput, discoveryTimeoutMs: number): SubagentWatcher {
  let isBound = false;
  let isStopped = false;
  let hasExpired = false;
  let hasSaid = false;
  const settle = (): void => {
    if (hasExpired && !isBound && !isStopped && !hasSaid) {
      hasSaid = true;
      input.onDiscoveryTimeout?.();
    }
  };
  const timer = setTimeout(() => {
    hasExpired = true;
    settle();
  }, discoveryTimeoutMs);
  return {
    bindConversationId: (conversationId: string | undefined): void => {
      if (isStopped || conversationId === "") {
        return;
      }
      isBound = conversationId !== undefined;
      settle();
    },
    stop: (): void => {
      isStopped = true;
      clearTimeout(timer);
    },
  };
}

export type { SubagentWatchInput };
export { idleWatcher };
