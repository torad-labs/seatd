import { collectFlagValues } from "../acp/acp-claude-flags.policy.ts";
import { isJsonRecord, parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import type { ToolLookup } from "../stream/operation.types.ts";

// Read the host's effective launch signals. The private workspace preference,
// provider, beta flags and model names cannot independently identify this mode.
const key = "ENABLE_TOOL_SEARCH";
const sourceKey = "anthropic/alwaysLoad";
const omitted: ToolLookup = { mode: "default", source: "omitted", upfrontKey: sourceKey };

function lookupValue(value: unknown, source: ToolLookup["source"]): ToolLookup {
  if (value === undefined) return omitted;
  const raw = typeof value === "string" ? value.trim().toLowerCase() : value;
  const mode = raw === "force" ? "force"
    : raw === true || raw === "true" || raw === "1" ? "on"
    : raw === false || raw === "false" || raw === "0" ? "off" : "unknown";
  return { mode, source, upfrontKey: sourceKey };
}

function combineLookup(left: ToolLookup, right: ToolLookup = omitted): ToolLookup {
  if (left.mode === "default") return right;
  if (right.mode === "default") return left;
  // Do not invent a precedence between contradictory host signals.
  const bothOn = [left.mode, right.mode].every(mode => mode === "force" || mode === "on");
  return { mode: left.mode === right.mode ? left.mode : bothOn ? "force" : "unknown",
    source: "multiple", upfrontKey: sourceKey };
}

function settingsLookup(value: unknown, source: ToolLookup["source"]): ToolLookup {
  if (value === undefined) return omitted;
  if (!isJsonRecord(value) || (value.env !== undefined && !isJsonRecord(value.env))) {
    return { ...omitted, source, mode: "unknown" };
  }
  return lookupValue(value.env?.[key], source);
}

/** The launcher may pass the host's JSON inline or a private settings file.
 * Keep only a closed enum. Never merge host environment into server settings. */
function launchLookup(args: readonly string[], environment: string | undefined,
  privateFile?: (path: string) => string | undefined): ToolLookup {
  const values = collectFlagValues(args);
  let lookup = lookupValue(environment, "environment");
  for (const [flag, source] of [["--settings","settings"],["--managed-settings","managed"]] as const) {
    for (const operand of values.get(flag) ?? []) {
      const text = operand.startsWith("/") ? privateFile?.(operand) : operand;
      lookup = combineLookup(lookup, settingsLookup(parseJsonRecordLine(text ?? "") ?? null, source));
    }
  }
  return lookup;
}

/** Only this narrow subset of initialize settings is implemented here. Do not
 * silently accept unrelated permission, environment or executable hook changes. */
function lookupOnly(env: unknown): boolean {
  return isJsonRecord(env) && Object.keys(env).every(name => name === key)
    && (env[key] === undefined || typeof env[key] === "string" || typeof env[key] === "boolean");
}
function initializeLookup(settings: unknown, managed: unknown): ToolLookup | false {
  if (isJsonRecord(settings) && settings.env !== undefined && !lookupOnly(settings.env)) return false;
  if (managed !== undefined && (!isJsonRecord(managed) || Object.keys(managed).some(k => k !== "env")
    || !lookupOnly(managed.env))) return false;
  return combineLookup(settingsLookup(settings, "initialize"), settingsLookup(managed, "managedInitialize"));
}

export { combineLookup, initializeLookup, launchLookup };
