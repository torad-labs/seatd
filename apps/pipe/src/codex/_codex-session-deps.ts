import type { AcpSessionMapping, JsonRecord, SdkBridgeHandle } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";

/*
 * The edges of a Codex session that a test neither watches nor changes: a folder that is there, an empty transcript, a
 * record nobody reads, and Desktop's servers bridged to nowhere.
 */

/** What a session is given for Desktop's own servers. */
const BRIDGE: SdkBridgeHandle = {
  urlPrefix: "http://127.0.0.1:1/mcp",
  token: "t",
  close: (): void => undefined,
};

/** A session's edges, with what it writes kept in `emitted` and with `own` in place of the edges a test is about. */
function codexDeps(
  emitted: JsonRecord[],
  own: Partial<CodexSessionDeps> & Pick<CodexSessionDeps, "startCodex">,
): CodexSessionDeps {
  let seq = 0;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    saveAttached: (): string => "/attached/file",
    moveSession: (): void => undefined,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", "--session-id=desktop-codex"]),
    now: () => Date.now(),
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startSdkBridge: () => Promise.resolve(BRIDGE),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: () => Promise.resolve(),
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
    ...own,
  };
}

/** A session map kept in `mappings`. */
function sessionMapIn(mappings: Map<string, AcpSessionMapping>): NonNullable<CodexSessionDeps["sessionMap"]> {
  return {
    read: (id: string) => Promise.resolve(mappings.get(id)),
    write: (id: string, mapping: AcpSessionMapping): Promise<void> => {
      mappings.set(id, mapping);
      return Promise.resolve();
    },
  };
}

export { BRIDGE, codexDeps, sessionMapIn };
