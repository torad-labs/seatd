import { chooseDefaultRoots, type ProofFinding, ROOT_FILE } from "@seatd/protocol/root-folder";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { type Env, rootDirOf, rootFileIn } from "./daemon-environment.ts";

/** The daemon's root folder, the default root beside it, and the files the daemon keeps in its root. */
interface DaemonRootFolder {
  readonly rootDir: AbsolutePath;
  readonly defaultRootDir: AbsolutePath | undefined;
  readonly socketPath: AbsolutePath;
  readonly databasePath: AbsolutePath;
  readonly hostTokenPath: AbsolutePath;
  readonly harnessProfilesPath: AbsolutePath;
}

/**
 * The default root: the standard root a daemon finds when none is named, `$XDG_STATE_HOME/seatd` or
 * `$HOME/.local/state/seatd` (docs/cli-reference.md, "Finding the daemon"), or undefined without a usable HOME. A seat
 * scope whose name says nothing of its root counts for this root's daemon alone.
 */
function defaultRootDirOf(env: Env): AbsolutePath | undefined {
  const roots = chooseDefaultRoots(env);
  if (!roots.ok) {
    return undefined;
  }
  const parsed = parseAbsolutePath(roots.value.standardRoot);
  if (!parsed.ok) {
    return undefined;
  }
  return parsed.value;
}

/** The daemon's root folder, by the rule every reader shares (docs/cli-reference.md, "Finding the daemon"), and what it keeps there. */
function rootFolderOf(env: Env, findLegacyProof: (path: string) => ProofFinding): DaemonRootFolder {
  const rootDir = rootDirOf(env, findLegacyProof);
  return {
    rootDir,
    defaultRootDir: defaultRootDirOf(env),
    socketPath: rootFileIn(rootDir, ROOT_FILE.socket),
    databasePath: rootFileIn(rootDir, ROOT_FILE.database),
    hostTokenPath: rootFileIn(rootDir, ROOT_FILE.hostToken),
    harnessProfilesPath: rootFileIn(rootDir, ROOT_FILE.harnessProfiles),
  };
}

export { rootFolderOf };
