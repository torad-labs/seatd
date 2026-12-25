import {
  createAgyMcpFolderSync,
  ownedAgyMcpFoldersIn,
  removeAgyMcpFolderSync,
  writeAgyMcpConfigSync,
} from "../adapters/host-files/agy-mcp-folder-files.adapter.ts";
import { hostBootId, hostPidDomain } from "../composition/platform.ts";
import type { AcpMcpServer, McpRegistration } from "./acp.types.ts";
import { agyMcpConfigOf, folderOwnerJsonOf, isFolderOwnerDead } from "./acp-agy-registration.policy.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { readLauncherIdentity } from "./acp-process-witnesses.adapter.ts";

/*
 * The MCP folder of a `seatd-pipe --agy` process (`acp-agy-registration.policy.ts`): made once before `agy` starts,
 * given to it as an added directory, rewritten whenever the session's servers change (`agy` reads it again as each
 * turn starts) and removed with the translator. It holds the loopback bridge's bearer, so it is the person's alone
 * (0700, the file 0600) under their runtime folder.
 *
 * A translator that is killed outright removes nothing. So each folder says which process made it, and a translator
 * that starts removes those whose process is proven dead (`isFolderOwnerDead`). Any other is left alone.
 */

const DEFAULT_TEMP_DIR = "/tmp";
const FOLDER_PREFIX = "seatd-pipe-mcp-";

interface AgyRegistration extends McpRegistration {
  /** Given to `agy` as an added directory, so it reads the MCP config there. */
  readonly dir: string;
  close(): void;
}

interface AgyRegistrationOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  log(line: string): void;
}

function runtimeRootsOf(env: AgyRegistrationOptions["env"]): readonly string[] {
  return [env.XDG_RUNTIME_DIR, env.TMPDIR, DEFAULT_TEMP_DIR].filter(
    (root): root is string => root?.startsWith("/") === true,
  );
}

function ownOwnerJson(host: FolderOrigin): string | undefined {
  const self = readLauncherIdentity(process.pid);
  if (self.kind !== "known") {
    return undefined;
  }
  return folderOwnerJsonOf(self.value, host);
}

/**
 * Removes the folders dead translators left in `root`. One that cannot be removed keeps no other, and no session from
 * starting.
 */
function sweepDeadFolders(root: string, host: FolderOrigin, log: (line: string) => void): void {
  const attempt = (clear: () => void): void => {
    try {
      clear();
    } catch (error: unknown) {
      log(`seatd-pipe: could not clear the MCP folders of dead sessions in ${root}: ${describeError(error)}`);
    }
  };
  attempt(() => {
    for (const { dir, ownerJson } of ownedAgyMcpFoldersIn(root, FOLDER_PREFIX)) {
      if (isFolderOwnerDead(ownerJson, host, readLauncherIdentity)) {
        attempt(() => removeAgyMcpFolderSync(dir));
      }
    }
  });
}

/**
 * The folder in the first runtime folder that takes it. Throws when none does: `agy` would have none of the session's
 * tools, so the session does not start.
 */
function createAgyRegistration(options: AgyRegistrationOptions): AgyRegistration {
  const name = `${FOLDER_PREFIX}${crypto.randomUUID()}`;
  const host: FolderOrigin = { pidDomain: hostPidDomain(), bootId: hostBootId() };
  const files = { ownerJson: ownOwnerJson(host), configJson: JSON.stringify(agyMcpConfigOf([])) };
  const roots = runtimeRootsOf(options.env);
  for (const root of roots) {
    sweepDeadFolders(root, host, options.log);
  }
  let failure = "no runtime folder";
  for (const root of roots) {
    try {
      const dir = createAgyMcpFolderSync(root, name, files);
      return {
        dir,
        write: (servers: readonly AcpMcpServer[]): void =>
          writeAgyMcpConfigSync(dir, JSON.stringify(agyMcpConfigOf(servers))),
        close: (): void => removeAgyMcpFolderSync(dir),
      };
    } catch (error: unknown) {
      failure = describeError(error);
    }
  }
  throw new Error(`no folder for agy's MCP servers could be made (${failure})`);
}

export type { AgyRegistration };
export { createAgyRegistration };
