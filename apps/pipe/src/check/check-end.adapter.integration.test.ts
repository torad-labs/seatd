import { expect, test } from "bun:test";
import {
  fileIdentitySync,
  makePrivateFolderSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { enderOf } from "./check-end.adapter.ts";
import { checkEnvOf } from "./check-env.policy.ts";
import type { ProcessRow } from "./check-processes.policy.ts";

/*
 * How a run that is not kept ends, with its session as the edge: a session whose close reports what outlived it, or
 * whose close fails. This protects that the run's folder is never removed while a process of the run may still use
 * it, an end forced by a second stop signal included, and that an end that fails part way still answers, with the
 * conversation not removed and why, so the run's record is written.
 */

const CONVERSATION = "conversation-1";
/** An agent that is never started: nothing here may ask it for a delete. */
const NO_AGENT = "/nonexistent/agy";
const OUTLIVER: ProcessRow = { pid: 4242, ppid: 1, args: "agy --acp" };

function shippedCheck(): AgentCheck {
  const check = Object.values(readAgentChecks({ builtIn, profiles: undefined }).checks).find(
    (each: AgentCheck) => each.harness === "antigravity",
  );
  if (check === undefined) {
    throw new Error("no built-in antigravity check");
  }
  return check;
}

/** Runs `body` with a run's folder, in a private folder of its own removed when it ends. */
async function withRunFolder(body: (runFolder: string) => Promise<void>): Promise<void> {
  const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-check-end-test-");
  try {
    await body(makePrivateFolderSync(folder, "seatd-check-"));
  } finally {
    removeFolderSync(folder);
  }
}

function enderFor(
  runFolder: string,
  close: () => Promise<readonly ProcessRow[]>,
): ReturnType<typeof enderOf> {
  return enderOf({
    check: shippedCheck(),
    env: checkEnvOf({}),
    isKept: false,
    folder: runFolder,
    session: { close, conversation: (): string => CONVERSATION },
    agent: NO_AGENT,
  });
}

test("a run's folder is left in place while a process of the run outlived its close", () =>
  withRunFolder(async (runFolder) => {
    const ended = await enderFor(runFolder, () => Promise.resolve([OUTLIVER])).end();

    expect(fileIdentitySync(runFolder)).toBeDefined();
    expect(ended.conversation).toMatchObject({ id: CONVERSATION, isRemoved: false });
    expect(ended.conversation?.reason).toStartWith("1 process(es) of the run outlived it");
  }));

test("an end forced by a second stop signal leaves the run's folder in place", () =>
  withRunFolder((runFolder) => {
    const ended = enderFor(runFolder, () => Promise.withResolvers<readonly ProcessRow[]>().promise).force();

    expect(fileIdentitySync(runFolder)).toBeDefined();
    expect(ended.conversation).toMatchObject({ id: CONVERSATION, isRemoved: false });
    return Promise.resolve();
  }));

test("an end that fails part way answers with the conversation not removed and why, never throws", () =>
  withRunFolder(async (runFolder) => {
    const ended = await enderFor(runFolder, () => Promise.reject(new Error("ps could not run"))).end();

    expect(ended.conversation).toEqual({
      id: CONVERSATION,
      isRemoved: false,
      reason: "the run's end failed: Error: ps could not run",
    });
  }));
