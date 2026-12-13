import {
  type Fields,
  isFields,
  optional,
  readFields,
  readName,
  readText,
} from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { workDirFromRules } from "./command-directory.policy.ts";
import { readWorkingDirectory } from "./configured-command.policy.ts";
import { readPresentation } from "./configured-presentation.policy.ts";
import { messageOf } from "./configured-profile-fields.policy.ts";
import {
  readEndpointEnv,
  readMessageChannel,
  readMessagePacing,
  readSessions,
} from "./configured-profile-sections.policy.ts";
import { readSessionRegistry } from "./configured-session-registry.policy.ts";
import { readTranscripts } from "./configured-transcript-layout.policy.ts";
import defaults from "./default-profiles.json" with { type: "json" };
import type { ExecutableRule, HarnessProfile, LaunchedCommand, TranscriptLayout } from "./harness.types.ts";
import { workDirOfLaunch } from "./harness-launch.policy.ts";
import { readPipeSections } from "./pipe-inbox.policy.ts";
import { PROFILE_KEYS } from "./profile-keys.policy.ts";
import { profileWarnings } from "./profile-warnings.policy.ts";
import { type SessionFlags, sessionsFromFlags } from "./session-flags.policy.ts";
import { readProfileNaming } from "./session-naming.policy.ts";

type CoreProfile = Pick<
  HarnessProfile,
  | "provider"
  | "executable"
  | "wakeText"
  | "endpointEnvKey"
  | "messageChannel"
  | "messagePacing"
  | "pipeTurn"
  | "pipeUsage"
  | "pipeInbox"
  | "pipeModelSwitch"
  | "pipeModelSwitches"
  | "pipeHarnessMap"
  | "bypassArgs"
>;

function readExecutable(raw: unknown): Result<ExecutableRule, string> {
  if (!isFields(raw)) {
    const name = readText(raw, "executable");
    if (!name.ok) {
      return name;
    }
    return ok({ kind: "bareName", name: name.value });
  }
  switch (raw.kind) {
    case "loginShell": {
      const fallback = readText(raw.fallback, "executable.fallback");
      if (!fallback.ok) {
        return fallback;
      }
      return ok({ kind: "loginShell", fallback: fallback.value });
    }
    case "localHarness": {
      const basename = readName(raw.basename, "executable.basename");
      if (!basename.ok) {
        return basename;
      }
      return ok({ kind: "localHarness", basename: basename.value });
    }
    case "bareName":
      return readExecutable(raw.name);
    default:
      return err("executable.kind must be 'bareName', 'loginShell' or 'localHarness'");
  }
}

function readCore(profile: Fields): Result<CoreProfile, string> {
  const provider = readName(profile.provider, "provider");
  if (!provider.ok) {
    return provider;
  }
  const executable = readExecutable(profile.executable);
  if (!executable.ok) {
    return executable;
  }
  const wakeText = optional(profile.wakeText, (present) => readText(present, "wakeText"));
  if (!wakeText.ok) {
    return wakeText;
  }
  const endpointEnvKey = optional(profile.endpointEnv, readEndpointEnv);
  if (!endpointEnvKey.ok) {
    return endpointEnvKey;
  }
  const messageChannel = optional(profile.messageChannel, readMessageChannel);
  if (!messageChannel.ok) {
    return messageChannel;
  }
  const messagePacing = optional(profile.messagePacing, readMessagePacing);
  if (!messagePacing.ok) {
    return messagePacing;
  }
  const pipe = readPipeSections(profile);
  if (!pipe.ok) {
    return pipe;
  }
  return ok({
    ...pipe.value,
    messageChannel: messageChannel.value,
    messagePacing: messagePacing.value,
    provider: provider.value,
    executable: executable.value,
    wakeText: wakeText.value,
    endpointEnvKey: endpointEnvKey.value,
  });
}

function sessionAsked(
  raw: unknown,
  context: {
    readonly sessions: Omit<SessionFlags, "isRunningSessionAsked">;
    readonly transcripts: TranscriptLayout | undefined;
  },
): boolean {
  if (isFields(raw) && typeof raw.isRunningSessionAsked === "boolean") {
    return raw.isRunningSessionAsked;
  }
  const { format } = context.transcripts ?? {};
  return (format === "dayFolders" || format === "sessionFiles") && context.sessions.resume !== undefined;
}

function profileFromDefinition(raw: unknown, overrides?: Fields): Result<HarnessProfile, string> {
  if (!isFields(raw)) {
    return err("the profile must be an object");
  }
  const fields = readFields(raw, { at: "the profile", keys: PROFILE_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const profile = fields.value;
  const core = readCore(profile);
  if (!core.ok) {
    return core;
  }
  const sessions = readSessions(profile.sessions);
  if (!sessions.ok) {
    return sessions;
  }
  const presentation = readPresentation(profile);
  if (!presentation.ok) {
    return presentation;
  }
  const transcripts = optional(profile.transcripts, readTranscripts);
  if (!transcripts.ok) {
    return transcripts;
  }
  const sessionRegistry = optional(profile.sessionRegistry, readSessionRegistry);
  if (!sessionRegistry.ok) {
    return sessionRegistry;
  }
  const sessionNaming = readProfileNaming(profile.sessions);
  if (!sessionNaming.ok) {
    return sessionNaming;
  }
  const directoryRules = optional(profile.workingDirectory, readWorkingDirectory);
  if (!directoryRules.ok) {
    return directoryRules;
  }
  let workDirOf: HarnessProfile["workDirOf"] = workDirOfLaunch;
  const rules = directoryRules.value;
  if (rules !== undefined) {
    workDirOf = (launch: LaunchedCommand): string | undefined => workDirFromRules(launch, rules);
  }
  return ok({
    ...core.value,
    definition: raw,
    overrides,
    warnings: profileWarnings(raw),
    ...presentation.value,
    sessions: sessionsFromFlags({
      ...sessions.value,
      isRunningSessionAsked: sessionAsked(profile.sessions, {
        sessions: sessions.value,
        transcripts: transcripts.value,
      }),
    }),
    transcripts: transcripts.value,
    sessionRegistry: sessionRegistry.value,
    sessionNaming: sessionNaming.value,
    workDirOf,
  });
}

function profileLabel(raw: unknown, index: number): string {
  let provider = "";
  if (isFields(raw) && typeof raw.provider === "string") {
    provider = ` (${raw.provider})`;
  }
  return `profile ${index + 1}${provider}`;
}

function mergeProfileFields(base: Fields, patch: Fields): Fields {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (key !== "__proto__" && key !== "constructor" && key !== "prototype") {
      const before = merged[key];
      merged[key] = value;
      if (isFields(value) && isFields(before)) {
        merged[key] = mergeProfileFields(before, value);
      }
    }
  }
  return merged;
}

function executableName(raw: unknown): string | undefined {
  if (typeof raw === "string") {
    return raw.slice(raw.lastIndexOf("/") + 1);
  }
  if (!isFields(raw)) {
    return undefined;
  }
  if (typeof raw.name === "string") {
    return executableName(raw.name);
  }
  if (typeof raw.basename === "string") {
    return executableName(raw.basename);
  }
  return undefined;
}

function defaultDefinitionOf(raw: Fields, known: readonly Fields[]): Fields | undefined {
  const latest = [...known].reverse();
  return (
    latest.find((profile) => profile.provider === raw.provider) ??
    latest.find(
      (profile) =>
        executableName(raw.executable) !== undefined &&
        executableName(profile.executable) === executableName(raw.executable),
    )
  );
}

function profileOverDefaults(raw: unknown, known: readonly Fields[]): Result<HarnessProfile, string> {
  if (!isFields(raw)) {
    return profileFromDefinition(raw);
  }
  const before = defaultDefinitionOf(raw, known);
  let definition = raw;
  if (before !== undefined) {
    definition = mergeProfileFields(before, raw);
  }
  return profileFromDefinition(definition, raw);
}

/** Known malformed values refuse the file; unknown optional fields only warn. */
function parseConfiguredProfiles(
  json: string,
  base: readonly HarnessProfile[] = [],
): Result<readonly HarnessProfile[], string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (parseError) {
    return err(`is not JSON: ${messageOf(parseError, "unreadable")}`);
  }
  if (!Array.isArray(parsed)) {
    return err("must be a JSON list of profiles");
  }
  const profiles: HarnessProfile[] = [];
  const known: Fields[] = [...defaults];
  for (const profile of base) {
    if (profile.definition !== undefined) {
      known.push(profile.definition);
    }
  }
  for (const [index, raw] of parsed.entries()) {
    const profile = profileOverDefaults(raw, known);
    if (!profile.ok) {
      return err(`${profileLabel(raw, index)}: ${profile.error}`);
    }
    profiles.push(profile.value);
    if (profile.value.definition !== undefined) {
      known.push(profile.value.definition);
    }
  }
  return ok(profiles);
}

function builtInProfileOf(provider: string): HarnessProfile {
  const shipped: readonly Fields[] = defaults;
  const definition = shipped.find((candidate) => candidate.provider === provider);
  const profile = profileFromDefinition(definition);
  if (!profile.ok) {
    throw new Error(`invalid shipped profile ${provider}: ${profile.error}`);
  }
  return profile.value;
}

export { builtInProfileOf, mergeProfileFields, parseConfiguredProfiles, profileFromDefinition };
