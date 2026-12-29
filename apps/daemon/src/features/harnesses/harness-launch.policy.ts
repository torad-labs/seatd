import { flagIndexIn } from "#kernel/option-args.ts";
import type { ChoiceFlags, ExecutableRule } from "./harness.types.ts";

/** What the daemon knows that decides which executable a declared seat starts as. */
export interface LaunchHost {
  /** `SEATD_LOCAL_HARNESS_BIN`, already validated at startup. */
  readonly localHarnessOverride: string | undefined;
  /** The daemon's own `SHELL`. */
  readonly loginShell: string | undefined;
}

/**
 * What a declared seat is started as (docs/cli-reference.md): a bare name, which trust resolves
 * from its own directories; the operator's login shell, the daemon's `SHELL` when it is an absolute
 * path, else the fallback, as Fleet's `resolveShellBin` does; or the local harness. Trust still judges
 * each one at the spawn, so a `SHELL` it refuses is refused loudly there, never swapped for another.
 */
export function executableToLaunch(rule: ExecutableRule, host: LaunchHost): string {
  switch (rule.kind) {
    case "bareName":
      return rule.name;
    case "loginShell": {
      const { loginShell } = host;
      if (loginShell?.startsWith("/") === true) {
        return loginShell;
      }
      return rule.fallback;
    }
    case "localHarness":
      return host.localHarnessOverride ?? rule.basename;
    default: {
      const unreachable: never = rule;
      throw new Error(`unknown executable rule: ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * The environment a declared seat starts with: the daemon's own, plus its declared endpoint in the
 * variable its profile reads it from. A seat with no endpoint, or a profile that takes none, gets the
 * daemon's environment as it is, so no other seat ever learns a seat's endpoint.
 */
export function seatEnvWithEndpoint(
  base: Readonly<Record<string, string>>,
  options: { readonly endpoint: string | undefined; readonly envKey: string | undefined },
): Readonly<Record<string, string>> {
  const { endpoint, envKey } = options;
  if (endpoint === undefined || envKey === undefined) {
    return base;
  }
  return { ...base, [envKey]: endpoint };
}

/**
 * The arguments that carry a declared seat's model and effort to a harness that takes them on its command line,
 * put in front of the declared args: without them the seat runs what its launcher picks, not what it was started
 * with. The flags are the profile's `choiceFlags`, so a harness that runs under another name takes them with its
 * profile. A declared arg that already names the flag, before any `--`, wins, so nothing is passed
 * twice; a blank value passes nothing; a harness with no flags, or no profile, gets none.
 */
export function choiceArgs(
  flags: ChoiceFlags | undefined,
  choice: {
    readonly model: string | undefined;
    readonly effort: string | undefined;
    /** The declared args, whose own flag for either wins. */
    readonly extraArgs: readonly string[];
  },
): readonly string[] {
  if (flags === undefined) {
    return [];
  }
  const args: string[] = [];
  for (const [key, value] of [
    ["model", choice.model],
    ["effort", choice.effort],
  ] as const) {
    const flag = flags[key];
    if (
      flag !== undefined &&
      value !== undefined &&
      value.trim().length > 0 &&
      flagIndexIn(choice.extraArgs, [flag]) === -1
    ) {
      args.push(flag, value);
    }
  }
  return args;
}
