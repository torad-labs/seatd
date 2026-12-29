import { expect, test } from "bun:test";
import { controlLine, createLineStream, findControlReply } from "../acp/_acp-fake.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * A line Desktop sends that is not JSON never reaches Codex and never stops the lines after it, and it is not lost
 * without a word: seatd-pipe's log says a line was ignored, so a message that did not arrive can be told from one
 * Codex never saw.
 */

const CLOCK_MS = 1_700_000_000_000;

function sessionDeps(emitted: JsonRecord[], logs: string[]): CodexSessionDeps {
  let seq = 0;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    saveAttached: (): string => "/attached/file",
    moveSession: (): void => undefined,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol"]),
    now: () => CLOCK_MS,
    uuid: (): string => {
      seq += 1;
      return `m-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (line: string): void => {
      logs.push(line);
    },
    startCodex: () => Promise.resolve({ connection: undefined, reason: "unavailable" }),
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:42000/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: () => Promise.resolve(),
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
  };
}

test("a line that is not JSON is logged as ignored, and the request after it is still answered", async () => {
  const emitted: JsonRecord[] = [];
  const logs: string[] = [];
  const stdin = createLineStream();
  const running = runCodexSession(sessionDeps(emitted, logs), stdin.iterable);
  stdin.pushText("{this is not json");
  stdin.push(controlLine("usage-1", { subtype: "get_usage", skipBehaviors: true }));
  stdin.end();
  await running;

  expect(logs.filter((line) => line.includes("ignoring malformed input line"))).toHaveLength(1);
  expect(findControlReply(emitted, "usage-1")).toMatchObject({ type: "control_response" });
});
