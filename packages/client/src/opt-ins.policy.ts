import { isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { AddedCapability } from "@seatd/protocol/verb-spec";

/**
 * A core verb's arguments with each opt-in the hello offers set to `true`, under the ones the caller set
 * itself. `added` is what the verb's spec says its capabilities add: a reply field behind one reaches every
 * caller once the daemon has it, and a daemon without it is sent nothing it does not read (docs/agent-integration.md
 * sections 3.1 and 8).
 */
export function withOptIns(
  args: JsonObject | undefined,
  offered: { readonly advertised: readonly string[]; readonly added: readonly AddedCapability[] },
): JsonObject | undefined {
  const optIns: [string, true][] = [];
  for (const added of offered.added) {
    if (added.optIn !== undefined && isCapabilityAdvertised(offered.advertised, added.capability)) {
      optIns.push([added.optIn, true]);
    }
  }
  if (optIns.length === 0) {
    return args;
  }
  return { ...Object.fromEntries(optIns), ...args };
}
