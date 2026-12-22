import type { EpisodeId } from "#kernel/episode-id.ts";
import type { ManagedIo } from "../extensions/fleet/managed.port.ts";
import type { RootBase } from "./daemon-base.ts";

/** The user's service manager, as far as a start asks after it. */
interface Stopping {
  isStopping(): Promise<boolean>;
}

/** What a managed launch that comes back is judged by besides its own journal. */
export function comebackFacts(
  base: Pick<RootBase, "host" | "storage">,
  options: {
    readonly parts: { readonly bootId?: string | undefined };
    readonly containment: { readonly userManager: Stopping };
  },
): Pick<ManagedIo, "bootId" | "isDone" | "isHostStopping"> {
  return {
    bootId: (): string | undefined => options.parts.bootId ?? base.host.machine.bootId(),
    isDone: (run: EpisodeId): boolean => base.storage.results.get(run) !== undefined,
    isHostStopping: (): Promise<boolean> => options.containment.userManager.isStopping(),
  };
}
