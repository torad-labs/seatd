import type { BriefModelIds } from "./acp-brief.policy.ts";
import type { GatewayModels } from "./acp-gateway-models.policy.ts";
import { arrayField, isJsonRecord } from "./acp-json.policy.ts";

/*
 * The model ids a `seatd-pipe --acp` session puts in front of its agent (`acp-brief.policy.ts`): the ones Claude
 * Desktop itself accepts, which it passes to the program it starts as `availableModels` in `--managed-settings`.
 * Only when Desktop passed none is the gateway on this machine asked for the ids it serves, and when that gives none
 * either the brief says so and why, so an id is never left to be guessed.
 */

const MANAGED_SETTINGS_FLAG = "--managed-settings";

function managedSettingsTextOf(args: readonly string[]): string | undefined {
  let text: string | undefined;
  for (const [index, arg] of args.entries()) {
    if (arg === MANAGED_SETTINGS_FLAG) {
      text = args[index + 1] ?? text;
    } else if (arg.startsWith(`${MANAGED_SETTINGS_FLAG}=`)) {
      text = arg.slice(MANAGED_SETTINGS_FLAG.length + 1);
    }
  }
  return text;
}

/** Desktop's `availableModels` from the `--managed-settings` it started the program with; none when it gave none. */
function desktopModelIdsOf(args: readonly string[]): readonly string[] {
  const text = managedSettingsTextOf(args);
  if (text === undefined) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return [];
    }
    throw error;
  }
  if (!isJsonRecord(parsed)) {
    return [];
  }
  const ids: string[] = [];
  for (const entry of arrayField(parsed, "availableModels")) {
    if (typeof entry === "string" && entry.length > 0 && !ids.includes(entry)) {
      ids.push(entry);
    }
  }
  return ids;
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
