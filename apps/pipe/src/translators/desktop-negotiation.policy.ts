import { desktopPromptOf } from "../acp/acp-brief.policy.ts";
import { matcherPatternOf } from "../acp/acp-hook-settings.policy.ts";
import { arrayField, isJsonRecord, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Command, RegisteredReview } from "../stream/operation.types.ts";
import { LOOKUP_ENV } from "./desktop-lookup.policy.ts";

/*
 * What Desktop registers when it opens a session. A session always opens: what the agent has no place for is left
 * out by name, and the ready message tells Desktop those names. A new Desktop release that asks for something more is
 * one more name there, never a session that does not start.
 */

type Opening = Extract<Command, { kind: "open" }>;
/** The fields an opening carries over, by their place in it. The SDK's version and the snapshot flag ask for nothing. */
const carried = new Set([
  "subtype",
  "hooks",
  "settings",
  "settings.model",
  "settings.effortLevel",
  "settings.env",
  `settings.env.${LOOKUP_ENV}`,
  "managedSettings",
  "managedSettings.env",
  `managedSettings.env.${LOOKUP_ENV}`,
  "additionalDirectories",
  "mcpServers",
  "servers",
  "sdkMcpServers",
  "sdkMcpServerManifests",
  "systemPrompt",
  "appendSystemPrompt",
  "forwardSubagentText",
  "agentSdkVersion",
  "systemPromptSnapshot",
]);
const EVERY_CALL = "*";

interface Registration {
  readonly reviews: RegisteredReview[];
  readonly prompts: string[];
  readonly omitted: string[];
}

/** What `record` asks at `place` of the opening that is not carried, by name. A field set to `false` asks nothing. */
function strayFields(record: JsonRecord | undefined, place = ""): string[] {
  return Object.entries(record ?? {})
    .filter(([key, value]) => !carried.has(`${place}${key}`) && value !== false && value !== null)
    .map(([key]) => `${place}${key}`);
}

/** The calls a review is for. A matcher that cannot be read is for every call: a review is never dropped for it. */
function matcherOf(entry: JsonRecord): string {
  const matcher = stringField(entry, "matcher");
  if (matcher === undefined || matcherPatternOf(matcher) === undefined) {
    return EVERY_CALL;
  }
  return matcher;
}

/** Takes one event's callbacks. False when the agent has no such event, or Desktop named nothing to call for it. */
function takeHook(registration: Registration, event: string, entry: unknown): boolean {
  if (!isJsonRecord(entry)) {
    return false;
  }
  const callbacks = arrayField(entry, "hookCallbackIds").filter(
    (id): id is string => typeof id === "string" && id !== "",
  );
  if (event === "PreToolUse") {
    const matcher = matcherOf(entry);
    registration.reviews.push(...callbacks.map((callback) => ({ matcher, callback })));
  } else if (event === "UserPromptSubmit") {
    registration.prompts.push(...callbacks);
  } else {
    return false;
  }
  return callbacks.length > 0;
}

function desktopOptions(request: JsonRecord): NonNullable<Opening["desktop"]> {
  const registration: Registration = { reviews: [], prompts: [], omitted: strayFields(request) };
  if (isJsonRecord(request.systemPrompt)) {
    // A prompt by the name of a preset holds no words that could be passed on.
    registration.omitted.push("systemPrompt");
  }
  for (const [event, group] of Object.entries(request.hooks ?? {})) {
    const entries = [group].flat();
    const taken = entries.filter((entry) => takeHook(registration, event, entry));
    if (taken.length < entries.length) {
      registration.omitted.push(`hooks.${event}`);
    }
  }
  return { instructions: desktopPromptOf(request) ?? "", ...registration };
}

export { desktopOptions, strayFields };
