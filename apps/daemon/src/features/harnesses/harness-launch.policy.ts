import { ok, type Result } from "#kernel/result.ts";
import type { ChoiceFlags, ExecutableRule, LaunchedCommand } from "./harness.types.ts";

/** The word that ends a program's options: what follows it is an operand, never a flag, as in a prompt that starts with `--`. */
const END_OF_OPTIONS = "--";

function namesFlag(extraArgs: readonly string[], flag: string): boolean {
  for (const word of extraArgs) {
    if (word === END_OF_OPTIONS) {
      return false;
    }
    if (word === flag || word.startsWith(`${flag}=`)) {
      return true;
    }
  }
  return false;
}

/** What the daemon knows that decides which executable a declared seat starts as. */
export interface LaunchHost {
  /** `SEATD_LOCAL_HARNESS_BIN`, already validated at startup. */
  readonly localHarnessOverride: string | undefined;
  /** The daemon's own `SHELL`. */
  readonly loginShell: string | undefined;
  isRegularFile(path: string): boolean;
}

/**
 * What a declared seat is started as (docs/cli-reference.md §3.3): a bare name, which trust resolves
 * from its own directories; the operator's login shell, the daemon's `SHELL` when it is an absolute
 * path, else the fallback, as Fleet's `resolveShellBin` does; or the local harness. Trust still judges
 * each one at the spawn, so a `SHELL` it refuses is refused loudly there, never swapped for another.
 */
export function executableToLaunch(rule: ExecutableRule, host: LaunchHost): Result<string, string> {
  switch (rule.kind) {
    case "bareName":
      return ok(rule.name);
    case "loginShell": {
      const { loginShell } = host;
      if (loginShell?.startsWith("/") === true) {
        return ok(loginShell);
      }
      return ok(rule.fallback);
    }
    case "localHarness":
      return ok(host.localHarnessOverride ?? rule.basename);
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

/** The directory a process launched as a harness works in, when its launch says only where it started. */
export function workDirOfLaunch(launch: LaunchedCommand): string {
  return launch.workDir;
}

/**
 * The arguments that carry a declared seat's model and effort to a harness that takes them on its command line,
 * put in front of the declared args. Until November 10, 2026 effort was for display and scheduling only, and the
 * model reached the seat in `SEATD_SEAT_MODEL` alone; a Claude seat then ran whatever its launcher chose for it
 * (every seat ran Fable at xhigh, whatever it was started with, on its owner's quota), so a harness that takes the
 * choice as flags is told it. The flags are the profile's `choiceFlags`, so a harness that runs under another name
 * takes them with its profile. A declared arg that already names the flag, before any `--`, wins, so nothing is passed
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
      !namesFlag(choice.extraArgs, flag)
    ) {
      args.push(flag, value);
    }
  }
  return args;
}
