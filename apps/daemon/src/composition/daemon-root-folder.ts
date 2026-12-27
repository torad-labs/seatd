import { chooseRoot, type ProofFinding, ROOT_FILE, ROOT_VARIABLE } from "@seatd/protocol/root-folder";
import { HARNESS_PROFILES_FILE } from "#features/harnesses/harness-settings.policy.ts";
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
 * `$HOME/.local/state/seatd` (docs/cli-reference.md section 3), or undefined without a usable HOME. A seat scope whose name
 * says nothing of its root counts for this root's daemon alone (docs/agent-integration.md, section 10.2).
 */
function defaultRootDirOf(env: Env): AbsolutePath | undefined {
  const rootNames = new Set([ROOT_VARIABLE.current, ...ROOT_VARIABLE.former]);
  const unnamed: Env = Object.fromEntries(Object.entries(env).filter(([name]) => !rootNames.has(name)));
  const choice = chooseRoot(unnamed);
  if (!choice.ok || choice.value.kind !== "default") {
    return undefined;
  }
  const parsed = parseAbsolutePath(choice.value.standardRoot);
  if (!parsed.ok) {
    return undefined;
  }
  return parsed.value;
}

/** The daemon's root folder, by the rule every reader shares (docs/cli-reference.md section 3), and what it keeps there. */
function rootFolderOf(env: Env, findLegacyProof: (path: string) => ProofFinding): DaemonRootFolder {
  const rootDir = rootDirOf(env, findLegacyProof);
  return {
    rootDir,
    defaultRootDir: defaultRootDirOf(env),
    socketPath: rootFileIn(rootDir, ROOT_FILE.socket),
    databasePath: rootFileIn(rootDir, ROOT_FILE.database),
    hostTokenPath: rootFileIn(rootDir, ROOT_FILE.hostToken),
    harnessProfilesPath: rootFileIn(rootDir, HARNESS_PROFILES_FILE),
  };
}

export { rootFolderOf };
