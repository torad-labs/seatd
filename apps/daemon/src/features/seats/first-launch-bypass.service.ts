import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";

/*
 * The one-shot bypass a session's first launch runs with (docs/architecture.md section 3): a fact set through
 * `bypassOnFirstLaunch`, held in memory against the session's id, handed once to the `pipeSpawn` whose
 * launch matches it, and forgotten there. Desktop's own import demotes a persisted bypass to acceptEdits,
 * which is why the flag goes on the program's argv at the first launch only: a fact the daemon holds for
 * ten minutes and never writes down.
 */

/** Whether the fact's id is the session a `--resume=<id>` or `--resume <id>` word names. */
function isResumeMatch(args: readonly string[], session: string): boolean {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--resume" && args[index + 1] === session) {
      return true;
    }
    if (args[index] === `--resume=${session}`) {
      return true;
    }
  }
  return false;
}

/** The facts this daemon holds, each with the moment it was last recorded at. */
type Facts = Map<string, { readonly recordedAt: number }>;

/** What a launch is matched against: the Desktop session that started it, and the program's own arguments. */
interface BypassedLaunch {
  /** The launch's `hostSession`, when its caller named one. */
  readonly hostSession: string | undefined;
  /** The program's argument words the caller resolved, as the launch records them. */
  readonly args: readonly string[];
  /** Optional absolute provider path so the profile's own session flags and `bypassArgs` apply. */
  readonly provider?: string | undefined;
}

interface LaunchProfileFacts {
  readonly declaredSession: string | undefined;
  readonly bypassArgs: readonly string[] | undefined;
}

interface TakenBypass {
  readonly isBypassed: boolean;
  readonly bypassArgs?: readonly string[] | undefined;
}

function matchesResumedSession(
  launch: BypassedLaunch,
  declaredSession: string | undefined,
  session: string,
): boolean {
  if (declaredSession !== undefined) {
    return declaredSession === session;
  }
  return isResumeMatch(launch.args, session);
}

/** How long a recorded fact waits for its launch before it lapses. */
export const PENDING_BYPASS_TTL_MS = 600_000;

export interface FirstLaunchBypass {
  /** Records, or records again, that the session's first matching launch runs in bypass. */
  record(session: string): void;
  /** Consumes the fact of the session this launch matches, if one is still held, and says so. */
  takeFor(launch: BypassedLaunch): boolean;
  /** Consumes the fact and returns any profile-configured `bypassArgs` for the matched launch. */
  takePlanFor(launch: BypassedLaunch): TakenBypass;
}

/** The daemon's memory of the facts: a restart lapses every one of them early. */
export function createFirstLaunchBypass(deps: {
  readonly clock: Clock;
  readonly logger: Logger;
  profileOf?(provider: string, args: readonly string[]): LaunchProfileFacts | undefined;
}): FirstLaunchBypass {
  const { clock, logger } = deps;
  const facts: Facts = new Map();
  const lapse = (): void => {
    const now = clock.now();
    for (const [session, fact] of facts) {
      if (now - fact.recordedAt >= PENDING_BYPASS_TTL_MS) {
        facts.delete(session);
        logger.info("a session's pending bypass lapsed before any launch matched it", { session });
      }
    }
  };
  const takePlanFor = (launch: BypassedLaunch): TakenBypass => {
    lapse();
    let profile: LaunchProfileFacts | undefined;
    if (launch.provider !== undefined) {
      profile = deps.profileOf?.(launch.provider, launch.args);
    }
    const { hostSession } = launch;
    if (hostSession !== undefined && facts.has(hostSession)) {
      facts.delete(hostSession);
      logger.info("a launch matched a session's pending bypass, and the fact is spent", {
        session: hostSession,
      });
      return {
        isBypassed: true,
        ...(profile?.bypassArgs !== undefined && { bypassArgs: profile.bypassArgs }),
      };
    }
    for (const [session] of facts) {
      if (matchesResumedSession(launch, profile?.declaredSession, session)) {
        facts.delete(session);
        logger.info("a launch resumed a session with a pending bypass, and the fact is spent", { session });
        return {
          isBypassed: true,
          ...(profile?.bypassArgs !== undefined && { bypassArgs: profile.bypassArgs }),
        };
      }
    }
    return { isBypassed: false };
  };
  return {
    record(session: string): void {
      lapse();
      facts.set(session, { recordedAt: clock.now() });
      logger.info("a session's first matching launch is to run in bypass", { session });
    },
    takeFor: (launch: BypassedLaunch): boolean => takePlanFor(launch).isBypassed,
    takePlanFor,
  };
}
