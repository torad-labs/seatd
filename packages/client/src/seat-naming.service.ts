import { GIT_FILES } from "./git-files.adapter.ts";
import { freeNameOf, seatNameFor } from "./seat-name.policy.ts";
import { workingFoldersOf } from "./working-folder.service.ts";

/**
 * The name the standard gives a seat that works in `cwd` and runs `session`, `<project>-<worktree>-<session>`
 * (docs/architecture.md section 1), read from the git files in `cwd` and the folders above it, never a git process.
 * The session is the harness session's name, or the program's (`programNameOf`) until a person names it. A name
 * one of `taken` holds takes the next count. Every launcher names its seats through this: `seat`, `seatd-pipe`,
 * other launchers built on the client, and the daemon when a person renames a seat's session.
 */
export async function seatNameAt(input: {
  readonly cwd: string;
  readonly session: string;
  readonly taken?: ReadonlySet<string> | undefined;
}): Promise<string> {
  const { cwd, session } = input;
  const places = await workingFoldersOf({ files: GIT_FILES, folders: [cwd] });
  const name = seatNameFor({ place: places.get(cwd) ?? { kind: "unknown" }, cwd, session });
  return freeNameOf(name, input.taken ?? new Set());
}
