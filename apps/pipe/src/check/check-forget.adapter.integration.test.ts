import { expect, test } from "bun:test";
import {
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
  writeExecutableSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { forgetConversation } from "./check-forget.adapter.ts";

/*
 * Asking the agent's own delete for a run's conversation, against scripted agents. This protects that the agent is
 * asked with the shipped command and the conversation's id as one argument, and that a delete that fails, or an agent
 * that cannot be started, is answered as not removed with the reason, never thrown, so the run still writes its
 * record.
 */

/** The shipped check of agy. */
function shippedCheck(): AgentCheck {
  const check = Object.values(readAgentChecks({ builtIn, profiles: undefined }).checks).find(
    (each: AgentCheck) => each.harness === "antigravity",
  );
  if (check === undefined) {
    throw new Error("no built-in antigravity check");
  }
  return check;
}

const CHECK: AgentCheck = shippedCheck();
const ID = crypto.randomUUID();

/** Runs `body` in a private folder of its own, removed when it ends. */
async function inFolder(body: (folder: string) => Promise<void>): Promise<void> {
  const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-check-forget-unit-");
  try {
    await body(folder);
  } finally {
    removeFolderSync(folder);
  }
}

/** A scripted agent that notes its arguments, one per line, and exits with `code`. */
function scriptedAgent(folder: string, code: number): string {
  const agent = `${folder}/agy`;
  writeExecutableSync(agent, `#!/bin/sh\nprintf '%s\\n' "$@" > "${folder}/asked"\nexit ${String(code)}\n`);
  return agent;
}

test("the agent is asked with its own delete command and the conversation's id as one argument", () =>
  inFolder(async (folder) => {
    const notRemovedBecause = await forgetConversation(CHECK, {
      agent: scriptedAgent(folder, 0),
      id: ID,
      env: {},
    });

    expect(notRemovedBecause).toBeUndefined();
    expect(readTextSync(`${folder}/asked`)).toBe(`conversations\nclean\n--yes\n${ID}\n`);
  }));

test("a delete that fails, or an agent that cannot start, is answered as not removed, saying why", () =>
  inFolder(async (folder) => {
    const failing = await forgetConversation(CHECK, { agent: scriptedAgent(folder, 1), id: ID, env: {} });
    const missing = await forgetConversation(CHECK, { agent: `${folder}/no-such-agent`, id: ID, env: {} });

    expect(failing).toBe(`${folder}/agy conversations clean --yes ${ID} exited 1`);
    expect(missing).toStartWith(`${folder}/no-such-agent conversations clean --yes ${ID} exited`);
  }));
