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
import { type CheckEnv, checkEnvOf } from "./check-env.policy.ts";
import { forgetConversation } from "./check-forget.adapter.ts";

/*
 * Asking the agent's own delete for a run's conversation, against scripted agents. This protects that the agent is
 * asked with the shipped command and the conversation's id as one argument, and that a delete that fails, or an agent
 * that cannot be started, is answered as not removed with the reason, never thrown, so the run still writes its
 * record. And that a delete that hangs, leaving a process that holds its output, or one the run stops, ends when the
 * check says, whatever holds its pipes.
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
const NO_VARIABLES: CheckEnv = checkEnvOf({});
/** A run nobody stops. */
const GOING: AbortSignal = new AbortController().signal;
const SHORT_FORGET_MS = 500;
/** Well past the short bound, and far short of the holder's life: a delete that waited on its pipes would pass it. */
const ENDS_WITHIN_MS = 10_000;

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
      env: NO_VARIABLES,
      stop: GOING,
    });

    expect(notRemovedBecause).toBeUndefined();
    expect(readTextSync(`${folder}/asked`)).toBe(`conversations\nclean\n--yes\n${ID}\n`);
  }));

test("a delete that fails, or an agent that cannot start, is answered as not removed, saying why", () =>
  inFolder(async (folder) => {
    const failing = await forgetConversation(CHECK, {
      agent: scriptedAgent(folder, 1),
      id: ID,
      env: NO_VARIABLES,
      stop: GOING,
    });
    const missing = await forgetConversation(CHECK, {
      agent: `${folder}/no-such-agent`,
      id: ID,
      env: NO_VARIABLES,
      stop: GOING,
    });

    expect(failing).toBe(`${folder}/agy conversations clean --yes ${ID} exited 1`);
    expect(missing).toStartWith(`${folder}/no-such-agent conversations clean --yes ${ID} `);
  }));

/**
 * A scripted agent whose delete starts a process outside its group that holds its output, writes that process's pid
 * to `holder`, and never ends.
 */
function hangingAgent(folder: string): string {
  const script = `${folder}/hanging.ts`;
  writeExecutableSync(
    script,
    [
      'const held = Bun.spawn(["sleep", "600"], { detached: true, stdin: "ignore", stdout: "inherit", stderr: "inherit" });',
      `await Bun.write(${JSON.stringify(`${folder}/holder`)}, String(held.pid));`,
      "held.unref();",
      "await Bun.sleep(600_000);",
    ].join("\n"),
  );
  const agent = `${folder}/agy`;
  writeExecutableSync(agent, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  return agent;
}

/** Ends the process the hanging agent left holding its output, if it started one. */
function endHolder(folder: string): void {
  const pid = Number(readTextSync(`${folder}/holder`));
  if (Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error: unknown) {
      process.stderr.write(`the holder ${String(pid)} was already gone: ${String(error)}\n`);
    }
  }
}

test(
  "a delete that hangs while a process it left holds its output ends at its bound, or at a stop",
  () =>
    inFolder(async (folder) => {
      const agent = hangingAgent(folder);
      const short: AgentCheck = { ...CHECK, times: { ...CHECK.times, forgetMs: SHORT_FORGET_MS } };
      const stopper = new AbortController();
      try {
        const started = Date.now();
        const timedOut = await forgetConversation(short, { agent, id: ID, env: NO_VARIABLES, stop: GOING });
        const timedMs = Date.now() - started;
        endHolder(folder);
        setTimeout(() => stopper.abort(), SHORT_FORGET_MS);
        const stopped = await forgetConversation(CHECK, {
          agent,
          id: ID,
          env: NO_VARIABLES,
          stop: stopper.signal,
        });

        expect(timedOut).toBe(
          `${agent} conversations clean --yes ${ID} did not end within 500 ms and was ended`,
        );
        expect(timedMs).toBeLessThan(ENDS_WITHIN_MS);
        expect(stopped).toStartWith("a second stop signal ended the run while");
      } finally {
        endHolder(folder);
      }
    }),
  ENDS_WITHIN_MS * 2,
);
