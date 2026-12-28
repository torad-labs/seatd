import { err, ok, type Result } from "#kernel/result.ts";
import { AGY_PROFILE } from "./agy.policy.ts";
import { CLAUDE_CODE_PROFILE } from "./claude-code.policy.ts";
import { CODEX_PROFILE } from "./codex.policy.ts";
import { mergeProfileFields, profileFromDefinition } from "./configured-profile.policy.ts";
import type { HarnessProfile, LaunchedCommand } from "./harness.types.ts";
import { OPENCLAW_PROFILE } from "./openclaw.policy.ts";

/** Optional defaults, including their UI aliases, come entirely from reloadable profile data. */
const BUILT_IN_PROFILES: readonly HarnessProfile[] = [
  CLAUDE_CODE_PROFILE,
  CODEX_PROFILE,
  OPENCLAW_PROFILE,
  AGY_PROFILE,
];

/** What a launch says of the harness it started: the executable's path, and whether trust started it as a login shell. */
interface LaunchIdentity {
  readonly executable: string;
  readonly isShell: boolean;
}

/** The file name a profile's executable has; undefined for the login shell, which is whichever the operator runs. */
function executableNameOf(profile: HarnessProfile): string | undefined {
  const { executable } = profile;
  switch (executable.kind) {
    case "bareName":
      return basenameOf(executable.name);
    case "localHarness":
      return basenameOf(executable.basename);
    case "loginShell":
      return undefined;
    default: {
      const unreachable: never = executable;
      throw new Error(`unknown executable rule: ${JSON.stringify(unreachable)}`);
    }
  }
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * Why a configured profile cannot join the profiles before it: a provider or an executable another
 * profile already has, since a declaration or a launch would then name two harnesses.
 */
function collisionOf(profile: HarnessProfile, before: readonly HarnessProfile[]): string | undefined {
  const providerOwner = before.find((known) => known.provider === profile.provider);
  if (providerOwner !== undefined) {
    return `provider '${profile.provider}' is already a profile's`;
  }
  const name = executableNameOf(profile);
  const executableOwner = before.find((known) => name !== undefined && executableNameOf(known) === name);
  if (executableOwner !== undefined) {
    return `executable '${name}' is already the ${executableOwner.provider} profile's`;
  }
  for (const alias of profile.executableAliases ?? []) {
    const owner = before.find((known) => known.executableAliases?.includes(alias));
    if (owner !== undefined) {
      return `executable alias '${alias}' is already the ${owner.provider} profile's`;
    }
  }
  return undefined;
}

/** The bare names provider trust allowlists: the profiles that are found by a bare name. */
function allowlistOf(profiles: readonly HarnessProfile[]): readonly string[] {
  return profiles.flatMap((profile: HarnessProfile): string[] => {
    if (profile.executable.kind === "bareName") {
      return [profile.executable.name];
    }
    return [];
  });
}

/** The profile of the harness a launch started, by its file name, or the login shell's for a shell. */
function profileOfLaunchIn(
  profiles: readonly HarnessProfile[],
  launch: LaunchIdentity,
): HarnessProfile | undefined {
  if (launch.isShell) {
    return profiles.find((profile) => profile.executable.kind === "loginShell");
  }
  const name = basenameOf(launch.executable);
  // A dedicated profile overrides a shared alias without changing the canonical program's data.
  return (
    profiles.find((profile) => executableNameOf(profile) === name) ??
    profiles.find((profile) => profile.executableAliases?.includes(name))
  );
}

/** The file name the local harness is accepted under; undefined when no profile is one. */
function localHarnessBasenameOf(profiles: readonly HarnessProfile[]): string | undefined {
  const localHarness = profiles.find((profile) => profile.executable.kind === "localHarness");
  if (localHarness === undefined) {
    return undefined;
  }
  return executableNameOf(localHarness);
}

/** The catalog of `profiles`, in their order. */
function catalogOf(profiles: readonly HarnessProfile[]): HarnessCatalog {
  return {
    profiles,
    profileOf: (provider: string): HarnessProfile | undefined =>
      profiles.find((profile) => profile.provider === provider),
    profileOfLaunch: (launch: LaunchIdentity): HarnessProfile | undefined =>
      profileOfLaunchIn(profiles, launch),
    allowlist: allowlistOf(profiles),
    localHarnessBasename: localHarnessBasenameOf(profiles),
    endpointProviders: profiles
      .filter((profile) => profile.endpointEnvKey !== undefined)
      .map((profile) => profile.provider),
  };
}

/** Every profile the daemon knows, and what each consumer reads from them. */
function patchedProfile(
  known: HarnessProfile | undefined,
  patch: Readonly<Record<string, unknown>>,
): Result<HarnessProfile, string> {
  if (known?.definition === undefined) {
    return err("the original profile has no JSON definition");
  }
  return profileFromDefinition(mergeProfileFields(known.definition, patch), patch);
}

export interface HarnessCatalog {
  /** The built-in profiles first, then the configured ones in the order they were given. */
  readonly profiles: readonly HarnessProfile[];
  /** The profile a declaration's provider names; undefined for one no profile describes. */
  profileOf(provider: string): HarnessProfile | undefined;
  /**
   * The profile of the harness a seat runs, from the executable it was launched as: by its file name,
   * and for a seat trust started as a login shell, the shell's. Undefined for an executable no profile
   * describes.
   */
  profileOfLaunch(launch: LaunchIdentity): HarnessProfile | undefined;
  /** The bare names provider trust allowlists. */
  readonly allowlist: readonly string[];
  /** The file name trust accepts the local harness under; undefined when no profile is one. */
  readonly localHarnessBasename: string | undefined;
  /** The providers that take a declared endpoint. */
  readonly endpointProviders: readonly string[];
}

/**
 * Merge explicit configuration fields over profiles selected by provider or executable basename.
 * Arrays replace, null disables an optional section, and every resulting profile is revalidated.
 */
export function addConfiguredProfiles(
  base: HarnessCatalog,
  configured: readonly HarnessProfile[],
): Result<HarnessCatalog, string> {
  const profiles: HarnessProfile[] = [...base.profiles];
  for (const [index, profile] of configured.entries()) {
    const patch = profile.overrides ?? profile.definition;
    const match = profiles.findIndex(
      (known) =>
        known.provider === profile.provider ||
        (executableNameOf(profile) !== undefined && executableNameOf(known) === executableNameOf(profile)),
    );
    if (match >= 0 && patch !== undefined) {
      const updated = patchedProfile(profiles[match], patch);
      if (!updated.ok) {
        return err(`profile ${index + 1} (${profile.provider}): ${updated.error}`);
      }
      const collision = collisionOf(
        updated.value,
        profiles.filter((_profile, at) => at !== match),
      );
      if (collision !== undefined) {
        return err(`profile ${index + 1} (${profile.provider}): ${collision}`);
      }
      profiles[match] = updated.value;
    } else {
      const collision = collisionOf(profile, profiles);
      if (collision !== undefined) {
        return err(`profile ${index + 1} (${profile.provider}): ${collision}`);
      }
      profiles.push(profile);
    }
  }
  return ok(catalogOf(profiles));
}

/**
 * Shipped JSON defaults, with runtime configuration applied field by field.
 */
export function buildHarnessCatalog(configured: readonly HarnessProfile[]): Result<HarnessCatalog, string> {
  return addConfiguredProfiles(catalogOf(BUILT_IN_PROFILES), configured);
}

/** An unprofiled command runs in a plain terminal, with argv unchanged and no model turn. */
export function plainProfileOf(provider: string): HarnessProfile {
  return {
    provider,
    executable: { kind: "bareName", name: provider },
    sessions: {
      freshStart: (extraArgs: readonly string[]) => ({ extraArgs, runningSessionId: undefined }),
      argsKeptOnResume: (extraArgs: readonly string[]) => extraArgs,
      declaredSession: () => undefined,
      sessionOfLaunch: () => undefined,
      resume: undefined,
      isRunningSessionAsked: false,
    },
    wakeText: undefined,
    endpointEnvKey: undefined,
    inputBox: undefined,
    heldPasteDialogs: [],
    transcripts: undefined,
    workDirOf: (launch: LaunchedCommand) => launch.workDir,
  };
}
