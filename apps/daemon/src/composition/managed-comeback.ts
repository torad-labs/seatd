import type { EpisodeId } from "#kernel/episode-id.ts";
import type { ManagedIo } from "../extensions/fleet/managed.port.ts";
import type { SupervisionOptions } from "./compiled-extensions.ts";
import type { RootBase } from "./daemon-base.ts";

/** What a managed launch that comes back is judged by besides its own journal. */
export function comebackFacts(
  base: Pick<RootBase, "host" | "storage">,
  options: Pick<SupervisionOptions, "parts" | "containment">,
): Pick<ManagedIo, "bootId" | "isDone" | "isHostStopping"> {
  return {
    bootId: (): string | undefined => options.parts.bootId ?? base.host.machine.bootId(),
    isDone: (run: EpisodeId): boolean => base.storage.results.get(run) !== undefined,
    isHostStopping: (): Promise<boolean> => options.containment.userManager.isStopping(),
  };
}
