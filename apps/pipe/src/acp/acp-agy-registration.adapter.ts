import {
  createAgyMcpFolderSync,
  removeAgyMcpFolderSync,
  writeAgyMcpConfigSync,
} from "../adapters/host-files/agy-mcp-folder-files.adapter.ts";
import type { AcpMcpServer, McpRegistration } from "./acp.types.ts";
import { agyMcpConfigOf } from "./acp-agy-registration.policy.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * The MCP folder of a `seatd-pipe --acp` process (`acp-agy-registration.policy.ts`): made once before `agy` starts,
 * given to it as an added directory, rewritten whenever the session's servers change (`agy` reads it again as each
 * turn starts) and removed with the translator. It holds what `agy` was once sent over ACP, the loopback bridge's
 * bearer among it, so it is the person's alone (0700, the file 0600) under their runtime folder.
 */

const DEFAULT_TEMP_DIR = "/tmp";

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

/** The folder in the first runtime folder that takes it; none, said once, when none does. */
function createAgyRegistration(options: AgyRegistrationOptions): AgyRegistration | undefined {
  const name = `seatd-pipe-mcp-${crypto.randomUUID()}`;
  let failure = "no runtime folder";
  for (const root of runtimeRootsOf(options.env)) {
    try {
      const dir = createAgyMcpFolderSync(root, name);
      writeAgyMcpConfigSync(dir, JSON.stringify(agyMcpConfigOf([])));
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
  options.log(`seatd-pipe: agy gets no MCP servers from this session; no MCP folder (${failure})`);
  return undefined;
}

export type { AgyRegistration };
export { createAgyRegistration };
