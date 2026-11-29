import { expect, test } from "bun:test";
import { probeChildEnv } from "../_child-env-probe.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { createBunAcpConnection } from "./acp-channel.adapter.ts";

/*
 * Integration test for the ACP stdio channel against a real child that closes its stdin while its stdout stays open,
 * the window in which a write fails with EPIPE before the channel has seen EOF: writes report nothing unhandled, and
 * a request still ends once the child is gone.
 */

const CLOSED_STDIN_SETTLE_MS = 100;
const WRITES = 20;

test("writes to an agent that closed its stdin raise nothing unhandled, and its requests end", async () => {
  const bridge = parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", "--acp-arg=exec 0<&-; sleep 5"]);
  const started = createBunAcpConnection(parseClaudeArgs([]), {
    bridge,
    cwd: "/tmp",
    env: Object.fromEntries([["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]]),
  });
  const { connection } = started;
  expect(connection).toBeDefined();
  await Bun.sleep(CLOSED_STDIN_SETTLE_MS);
  for (let index = 0; index < WRITES; index += 1) {
    connection?.notify("session/cancel", { sessionId: `s-${index}` });
  }
  const answer = connection?.request("session/prompt", { sessionId: "s", prompt: [] });
  await Bun.sleep(CLOSED_STDIN_SETTLE_MS);
  connection?.close();

  expect(await answer).toEqual({ kind: "ended" });
});

test("the ACP child receives none of the translator's Claude credentials", async () => {
  const answer = await probeChildEnv(
    (binary, env) =>
      createBunAcpConnection(parseClaudeArgs([]), {
        bridge: parseAcpBridgeConfig([`--acp-bin=${binary}`]),
        cwd: "/tmp",
        env,
      }).connection,
  );
  expect(answer).toEqual({ kind: "result", result: { present: ["SEATD_TEST_KEEP"] } });
});

/** A child that answers its first request with the word after its script: the shell's own name when none was added. */
const REPORT_ADDED_WORD = `IFS= read -r request || exit 1; printf '{"jsonrpc":"2.0","id":1,"result":{"added":"%s"}}\\n' "$0"`;

async function wordAddedInBypass(bridgeArgs: readonly string[]): Promise<unknown> {
  const { connection } = createBunAcpConnection(parseClaudeArgs(["--permission-mode=bypassPermissions"]), {
    bridge: parseAcpBridgeConfig([
      "--acp-bin=/bin/sh",
      "--acp-arg=-c",
      `--acp-arg=${REPORT_ADDED_WORD}`,
      ...bridgeArgs,
    ]),
    cwd: "/tmp",
    env: Object.fromEntries([["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]]),
  });
  try {
    return await connection?.request("probe", {});
  } finally {
    connection?.close();
  }
}

test("a session in bypass starts the agent with no flag of the bridge's own: approvals stay the bridge's to answer", async () => {
  expect(await wordAddedInBypass([])).toEqual({ kind: "result", result: { added: "/bin/sh" } });
});

test("a session in bypass starts the agent with the approve-everything flag the launch names", async () => {
  expect(await wordAddedInBypass(["--acp-bypass-flag=--yolo"])).toEqual({
    kind: "result",
    result: { added: "--yolo" },
  });
});
