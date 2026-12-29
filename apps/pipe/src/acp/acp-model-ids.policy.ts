import { pickerModelsOf } from "../pipe/pipe-start-model.policy.ts";
import type { BriefModelIds } from "./acp-brief.policy.ts";
import type { GatewayModels } from "./acp-gateway-models.policy.ts";

/*
 * The model ids a `seatd-pipe --agy` session puts in front of its agent (`acp-brief.policy.ts`): the ones Claude
 * Desktop itself accepts, which it passes to the program it starts as `availableModels` in `--managed-settings`.
 * Only when Desktop passed none is the gateway on this machine asked for the ids it serves, and when that gives none
 * either the brief says so and why, so an id is never left to be guessed.
 */

/** Desktop's `availableModels` from the `--managed-settings` it started the program with; none when it gave none. */
function desktopModelIdsOf(args: readonly string[]): readonly string[] {
  return [...new Set(pickerModelsOf(args))];
}

/** What the brief says of model ids: Desktop's own list first, else the gateway's, else why there is none. */
function briefModelIdsOf(desktopIds: readonly string[], gateway: GatewayModels): BriefModelIds {
  if (desktopIds.length > 0) {
    return { kind: "desktop", ids: desktopIds };
  }
  if (gateway.kind === "ids") {
    return { kind: "gateway", ids: gateway.ids };
  }
  return { kind: "none", reason: `Claude Desktop passed none, and ${gateway.reason}.` };
}

export { briefModelIdsOf, desktopModelIdsOf };
