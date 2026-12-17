import { expect, test } from "bun:test";
import {
  fileIdentitySync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { enderOf } from "./check-end.adapter.ts";
import { checkEnvOf } from "./check-env.policy.ts";
import type { ProcessRow } from "./check-processes.policy.ts";
import type { EndedNow } from "./check-table.adapter.ts";

/*
 * How a run that is not kept ends, with its session as the edge: a session whose close reports what outlived it, or
 * fails, and whose processes a forced end does or does not end. This protects that the run's folder is never removed
 * while a process of the run may still use it, and is removed by a forced end that ended them all and is left by one
 * that could not read the process table to confirm it; that a folder left notes who the run was, so a later check can tell when it is gone; that an end that fails part way still answers,
 * with the conversation not removed and why, so the run's record is written; and that an end forced before the agent
 * named its conversation says one may remain.
 */

const CONVERSATION = "conversation-1";
/** An agent that is never started: nothing here may ask it for a delete. */
const NO_AGENT = "/nonexistent/agy";
const OUTLIVER: ProcessRow = { pid: 4242, ppid: 1, args: "agy --acp" };
/** A forced end that ended every process of the run. */
const ALL_ENDED: EndedNow = { left: [], isConfirmed: true, hasReading: true };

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

const MARK = "SEATD_AGENT_CHECK_RUN=run-1";

/** A run's session whose close is never done, for an end a second stop signal forces. */
function neverClosed(): Promise<readonly ProcessRow[]> {
  return Promise.withResolvers<readonly ProcessRow[]>().promise;
}

function enderFor(
  runFolder: string,
  close: () => Promise<readonly ProcessRow[]>,
  session: { readonly conversation: string | undefined; readonly forced?: EndedNow },
): ReturnType<typeof enderOf> {
  return enderOf({
    check: shippedCheck(),
    env: checkEnvOf({}),
    isKept: false,
    folder: runFolder,
    session: {
      close,
      conversation: (): string | undefined => session.conversation,
      endNow: (): EndedNow => session.forced ?? ALL_ENDED,
      mark: MARK,
    },
    agent: NO_AGENT,
  });
}

/** The note a left folder holds, as a later check reads it. */
function noteOf(runFolder: string): unknown {
  return JSON.parse(readTextSync(`${runFolder}/seatd-check-left.json`) ?? "null");
}

test("a run's folder is left in place while a process of the run outlived its close", () =>
  withRunFolder(async (runFolder) => {
    const ended = await enderFor(runFolder, () => Promise.resolve([OUTLIVER]), {
      conversation: CONVERSATION,
    }).end();

    expect(fileIdentitySync(runFolder)).toBeDefined();
    expect(noteOf(runFolder)).toEqual({ pid: process.pid, mark: MARK, rows: [OUTLIVER] });
    expect(ended.conversation).toMatchObject({ id: CONVERSATION, isRemoved: false });
    expect(ended.conversation?.reason).toStartWith("1 process(es) of the run outlived it");
  }));

test("an end forced by a second stop signal that ended every process of the run removes its folder", () =>
  withRunFolder((runFolder) => {
    const ended = enderFor(runFolder, neverClosed, { conversation: CONVERSATION }).force();

    expect(fileIdentitySync(runFolder)).toBeUndefined();
    expect(ended).toEqual({
      left: [],
      conversation: { id: CONVERSATION, isRemoved: false, reason: "a second stop signal ended the run" },
    });
    return Promise.resolve();
  }));

test("an end forced while a process of the run cannot be ended leaves its folder, with a note naming it", () =>
  withRunFolder((runFolder) => {
    const ended = enderFor(runFolder, neverClosed, {
      conversation: CONVERSATION,
      forced: { left: [OUTLIVER], isConfirmed: true, hasReading: true },
    }).force();

    expect(fileIdentitySync(runFolder)).toBeDefined();
    expect(noteOf(runFolder)).toEqual({ pid: process.pid, mark: MARK, rows: [OUTLIVER] });
    expect(ended.left).toEqual([OUTLIVER]);
    expect(ended.conversation?.reason).toStartWith("1 process(es) of the run outlived it");
    return Promise.resolve();
  }));

test("an end forced while the process table cannot be read leaves its folder, noting what it could not confirm", () =>
  withRunFolder((runFolder) => {
    const ended = enderFor(runFolder, neverClosed, {
      conversation: CONVERSATION,
      forced: { left: [OUTLIVER], isConfirmed: false, hasReading: true },
    }).force();

    expect(fileIdentitySync(runFolder)).toBeDefined();
    expect(noteOf(runFolder)).toEqual({ pid: process.pid, mark: MARK, rows: [OUTLIVER] });
    expect(ended.left).toEqual([OUTLIVER]);
    expect(ended.conversation?.reason).toStartWith("1 process(es) of the run outlived it");
    return Promise.resolve();
  }));

test("an end forced before the agent named its conversation records that one may remain, not removed", () =>
  withRunFolder((runFolder) => {
    const ended = enderFor(runFolder, neverClosed, { conversation: undefined }).force();

    expect(ended.conversation).toEqual({
      id: undefined,
      isRemoved: false,
      reason:
        "the run ended before the agent named the conversation it may have opened, so it was not deleted: a second stop signal ended the run",
    });
    return Promise.resolve();
  }));

test("an end that fails part way answers with the conversation not removed and why, never throws", () =>
  withRunFolder(async (runFolder) => {
    const ended = await enderFor(runFolder, () => Promise.reject(new Error("ps could not run")), {
      conversation: CONVERSATION,
    }).end();

    expect(ended.conversation).toEqual({
      id: CONVERSATION,
      isRemoved: false,
      reason: "the run's end failed: Error: ps could not run",
    });
  }));
