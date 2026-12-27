import { resolveTranscriptLayout } from "#adapters/transcripts/transcript-layout.adapter.ts";
import type { TranscriptLocator } from "#adapters/transcripts/transcript-locator.adapter.ts";
import type { HarnessProfile, SessionNaming } from "#features/harnesses/harness.types.ts";
import { launchNamingOf, namedLaunchArgs } from "#features/harnesses/session-naming.policy.ts";
import { namedEntriesIn, personNameOf } from "#features/harnesses/session-person-name.policy.ts";
import type { SessionNameLines } from "#features/names/session-name-lines.port.ts";
import type { SeatServiceDeps } from "#features/seats/seat-service-deps.port.ts";

/*
 * The arguments a seat's process starts with (docs/architecture.md section 3): a harness that names its sessions by an
 * argument gains the seat's name, `--name <seat>` for Claude Code. A launch into a session that already has a name a
 * person gave it keeps theirs (section 4): the session's names are read from its transcript, every line that names
 * it, before the process starts, and the seat's name is passed only when the session has none or its newest is one of
 * the seat's own.
 */

type LaunchNamingInput = Parameters<NonNullable<SeatServiceDeps["launchArguments"]>>[0];

/** What the launch reads a session's names with: the harness profiles, and the transcripts where they lie. */
interface LaunchNamingParts {
  profileOfLaunch(launch: LaunchNamingInput): HarnessProfile | undefined;
  readonly homeDir: string;
  readonly lines: Pick<SessionNameLines, "linesHolding">;
  readonly locator: Pick<TranscriptLocator, "findPinnedTranscript" | "findSessionFile">;
}

function transcriptPathOf(
  parts: LaunchNamingParts,
  layout: HarnessProfile["transcripts"],
  lookup: { readonly workDir: string; readonly sessionId: string },
): string | undefined {
  if (layout?.format === "processRecords") {
    return parts.locator.findPinnedTranscript(layout, { homeDir: parts.homeDir, ...lookup });
  }
  if (layout?.format === "sessionFiles") {
    return parts.locator.findSessionFile(layout, { homeDir: parts.homeDir, ...lookup });
  }
  return undefined;
}

/**
 * Every name the session the launch runs was given, oldest first, from its transcript read through; none for a
 * session not begun yet, and undefined when its transcript cannot be found or read.
 */
function namesOfSession(
  parts: LaunchNamingParts,
  launch: {
    readonly input: LaunchNamingInput;
    readonly naming: SessionNaming;
    readonly profile: HarnessProfile;
  },
): readonly string[] | undefined {
  const { input, naming, profile } = launch;
  const { session, workDir } = input;
  const layout = resolveTranscriptLayout(profile.transcripts, { homeDir: parts.homeDir, env: input.env });
  if (session === undefined || workDir === undefined) {
    return undefined;
  }
  const path = transcriptPathOf(parts, layout, { workDir, sessionId: session });
  if (path === undefined) {
    return undefined;
  }
  // Every entry that names a session holds its name field, so a line without it is no name and is never parsed.
  const lines = parts.lines.linesHolding(path, `"${naming.nameField}"`);
  if (lines === undefined) {
    return undefined;
  }
  return namedEntriesIn(naming, lines)
    .filter((entry) => entry.session === session)
    .map((entry) => entry.name);
}

/** The arguments the seat's process starts with, named after the seat unless its session keeps a person's name. */
function launchArgumentsOf(parts: LaunchNamingParts, launch: LaunchNamingInput): readonly string[] {
  const profile = parts.profileOfLaunch(launch);
  const naming = launchNamingOf(profile, launch.executable);
  if (naming !== undefined && profile !== undefined && launch.session !== undefined) {
    const names = namesOfSession(parts, { input: launch, naming, profile });
    const seatNames = new Set<string>(launch.names);
    // A session whose names cannot be read keeps what it is called, and one a person named keeps their name.
    if (names === undefined || personNameOf(naming, { names, seatNames }) !== undefined) {
      return launch.args;
    }
  }
  return namedLaunchArgs(naming, { args: launch.args, name: launch.seat });
}

export type { LaunchNamingParts };
export { launchArgumentsOf };
