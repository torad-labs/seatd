import type { PipeModelSwitch, PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { PipeOptions } from "./pipe-options.policy.ts";

/**
 * What the launcher adds to a translator's own arguments: its own options, and what it learned of the daemon holding
 * the seat. Only a daemon advertising `pipe-peer-socket` reaches its own bridge by the record's `bridge` mark, so
 * only under one of those may the bridge name the peer socket it serves in its session record; under an older daemon
 * the launcher says nothing and the bridge keeps the record that daemon has always read.
 */
const PEER_SOCKET_ON = "--peer-socket=on";

/** The options of the launcher that are a bridge's to act on. */
function bridgeFlagsOf(options: Pick<PipeOptions, "extraSettings" | "agyReads">): string[] {
  const flags = options.extraSettings.map((path) => `--extra-settings=${path}`);
  if (options.agyReads !== undefined) {
    flags.push(`--agy-reads=${options.agyReads}`);
  }
  return flags;
}

function withTranslatorArgs(
  plan: PipeSpawnResult,
  input: { readonly options: PipeOptions; readonly hasPeerSocketCapability: boolean },
): PipeSpawnResult {
  const extra = bridgeFlagsOf(input.options);
  if (input.hasPeerSocketCapability) {
    extra.push(PEER_SOCKET_ON);
  }
  if (extra.length === 0) {
    return plan;
  }
  const append = (entry: PipeModelSwitch): PipeModelSwitch => ({
    ...entry,
    translatorArgs: [...(entry.translatorArgs ?? []), ...extra],
  });
  let modelSwitch: PipeModelSwitch | undefined;
  if (plan.modelSwitch !== undefined) {
    modelSwitch = append(plan.modelSwitch);
  }
  return { ...plan, modelSwitch, modelSwitches: plan.modelSwitches?.map(append) };
}

export { bridgeFlagsOf, PEER_SOCKET_ON, withTranslatorArgs };
