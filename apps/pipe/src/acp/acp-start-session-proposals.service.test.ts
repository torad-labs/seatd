import { expect, test } from "bun:test";
import { createCcdSessionMgmtFake, textReply } from "./_ccd-session-mgmt-fake.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { isSameModelId, mcpReplyTextOf } from "./acp-start-session-model.policy.ts";
import { createStartSessionEnforcer, type Every } from "./acp-start-session-proposals.service.ts";

/*
 * A proposal asking for a model and effort gets the same enforcement as a direct start, once its session starts:
 * when the model starts the card by its `proposal_id`, and when the user clicks Start while the parent is idle, which
 * Desktop shows only as a new linked session. A dismissed proposal is forgotten, a session linked before the proposal
 * is never touched, a proposal is enforced once, and the watch stops when nothing is kept or the bridge closes.
 */

const CARBON = "claude-antigravity--gem-4-carbon[1m]";
const OPUS = "claude-opus-5-5[1m]";
const BRIEF = "Probe the capability map.";
const TASK_ID = "task_1b51a4fe";
const CHILD = "local_abc-123";
const PROBE = { sessionId: CHILD, title: "Probe", name: "probe" } as const;
const POLL_MS = 1500;
const SETTLE_TRIES = 200;

function call(name: string, args: JsonRecord): JsonRecord {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
}

const PROPOSE = call("start_session", {
  initiation: "own_initiative",
  context: "fresh",
  model: CARBON,
  effort: "high",
  title: "Probe",
  name: "probe",
  prompt: BRIEF,
});
const PROPOSED = textReply(
  `Proposed session "Probe" (task_id: ${TASK_ID}). The user can start it from the card.`,
);
const STARTED = textReply(`Started session "Probe" (session_id: ${CHILD}, name: probe).`);

/** The clock's repeating timer, held by the test: it ticks when the test says, and says whether it was stopped. */
function heldTimer(): {
  readonly every: Every;
  tick(): void;
  isRunning(): boolean;
  readonly periods: number[];
} {
  let tick: (() => void) | undefined;
  const periods: number[] = [];
  return {
    every: (milliseconds: number, each: () => void): (() => void) => {
      periods.push(milliseconds);
      tick = each;
      return (): void => {
        tick = undefined;
      };
    },
    tick: (): void => tick?.(),
    isRunning: (): boolean => tick !== undefined,
    periods,
  };
}

async function settle(isDone: () => boolean, triesLeft: number = SETTLE_TRIES): Promise<void> {
  if (isDone() || triesLeft === 0) {
    return;
  }
  await Bun.sleep(1);
  await settle(isDone, triesLeft - 1);
}

/** Waits until the watch's read after the proposal's own has been answered and gone through. */
async function readsFinished(fake: ReturnType<typeof createCcdSessionMgmtFake>): Promise<void> {
  await settle(() => fake.calls.filter((entry) => entry.tool.endsWith(".list_sessions")).length === 2);
  await Bun.sleep(1);
}

function setup(): {
  readonly fake: ReturnType<typeof createCcdSessionMgmtFake>;
  readonly timer: ReturnType<typeof heldTimer>;
  readonly enforcer: ReturnType<typeof createStartSessionEnforcer>;
} {
  const fake = createCcdSessionMgmtFake({ actualModel: OPUS, actualEffort: "medium" });
  const timer = heldTimer();
  const enforcer = createStartSessionEnforcer({
    forward: fake.forward,
    sleep: fake.sleep,
    every: timer.every,
  });
  return { fake, timer, enforcer };
}

function sessionsTouched(calls: ReadonlyArray<{ readonly args: JsonRecord }>): Set<string | undefined> {
  return new Set(
    calls.map((entry) => stringField(entry.args, "session_id")).filter((id) => id !== undefined),
  );
}

test("a proposal the model starts by its proposal_id gets its model, effort and brief enforced", async () => {
  const { fake, timer, enforcer } = setup();
  expect(await enforcer.afterCall({ serverName: "ccd_session", message: PROPOSE, reply: PROPOSED })).toBe(
    PROPOSED,
  );
  expect(timer.periods).toEqual([POLL_MS]);

  const out = await enforcer.afterCall({
    serverName: "ccd_session",
    message: call("start_session", wireObject([["proposal_id", TASK_ID]])),
    reply: STARTED,
  });
  expect(fake.delivered).toHaveLength(1);
  expect(fake.delivered[0]?.message).toBe(BRIEF);
  expect(isSameModelId(fake.delivered[0]?.model, CARBON)).toBe(true);
  expect(fake.calls.find((entry) => entry.tool.endsWith(".set_session_effort"))?.args).toMatchObject({
    effort: "high",
  });
  expect(mcpReplyTextOf(out)).toContain("restarted the turn");
  expect(timer.isRunning()).toBe(false);
});

test("a proposal the user starts from its card while the parent is idle is enforced once, its brief sent once", async () => {
  const { fake, timer, enforcer } = setup();
  await enforcer.afterCall({ serverName: "ccd_session", message: PROPOSE, reply: PROPOSED });
  timer.tick();
  await readsFinished(fake);
  expect(fake.delivered).toEqual([]);

  fake.link(PROBE);
  timer.tick();
  await settle(() => fake.delivered.length === 1);
  expect(fake.delivered).toHaveLength(1);
  expect(isSameModelId(fake.delivered[0]?.model, CARBON)).toBe(true);
  expect(timer.isRunning()).toBe(false);
  timer.tick();
  await Bun.sleep(1);
  expect(fake.delivered).toHaveLength(1);
});

test("a dismissed proposal is forgotten and the watch stops", async () => {
  const { fake, timer, enforcer } = setup();
  await enforcer.afterCall({ serverName: "ccd_session", message: PROPOSE, reply: PROPOSED });
  await enforcer.afterCall({
    serverName: "ccd_session",
    message: call("dismiss_task", wireObject([["task_id", TASK_ID]])),
    reply: textReply("Dismissed."),
  });
  expect(timer.isRunning()).toBe(false);
  fake.link(PROBE);
  await enforcer.afterCall({
    serverName: "ccd_session",
    message: call("start_session", wireObject([["proposal_id", TASK_ID]])),
    reply: STARTED,
  });
  expect(fake.delivered).toEqual([]);
});

test("a session linked before the proposal, with its title and name, is never touched", async () => {
  const { fake, timer, enforcer } = setup();
  fake.link({ ...PROBE, sessionId: "local_old-1" });
  await enforcer.afterCall({ serverName: "ccd_session", message: PROPOSE, reply: PROPOSED });
  timer.tick();
  await readsFinished(fake);
  expect(sessionsTouched(fake.calls).has("local_old-1")).toBe(false);

  fake.link(PROBE);
  timer.tick();
  await settle(() => fake.delivered.length === 1);
  expect(fake.delivered).toHaveLength(1);
  expect(sessionsTouched(fake.calls)).toEqual(new Set([CHILD]));
});

test("closing the bridge stops the watch and forgets every proposal", async () => {
  const { fake, timer, enforcer } = setup();
  await enforcer.afterCall({ serverName: "ccd_session", message: PROPOSE, reply: PROPOSED });
  expect(timer.isRunning()).toBe(true);
  enforcer.close();
  expect(timer.isRunning()).toBe(false);
  fake.link(PROBE);
  await enforcer.afterCall({
    serverName: "ccd_session",
    message: call("start_session", wireObject([["proposal_id", TASK_ID]])),
    reply: STARTED,
  });
  expect(fake.delivered).toEqual([]);
});

test("unstarted proposals expire after their TTL and stop polling cleanly", async () => {
  const fake = createCcdSessionMgmtFake({ actualModel: OPUS, actualEffort: "medium" });
  const timer = heldTimer();
  let currentMs = 1000;
  const ttlMs = 5000;
  const enforcer = createStartSessionEnforcer({
    forward: fake.forward,
    sleep: fake.sleep,
    every: timer.every,
    now: (): number => currentMs,
    proposalTtlMs: ttlMs,
  });
  await enforcer.afterCall({ serverName: "ccd_session", message: PROPOSE, reply: PROPOSED });
  expect(timer.isRunning()).toBe(true);
  const listsBefore = fake.calls.filter((entry) => entry.tool.endsWith(".list_sessions")).length;

  currentMs += ttlMs + 1;
  timer.tick();
  await Bun.sleep(1);

  expect(timer.isRunning()).toBe(false);
  expect(fake.calls.filter((entry) => entry.tool.endsWith(".list_sessions")).length).toBe(listsBefore);
});

test("keeping a second proposal does not mark a newly linked session matching an active proposal as known", async () => {
  const { fake, timer, enforcer } = setup();
  await enforcer.afterCall({ serverName: "ccd_session", message: PROPOSE, reply: PROPOSED });

  fake.link(PROBE);

  const secondPropose = call("start_session", {
    initiation: "own_initiative",
    context: "fresh",
    model: CARBON,
    title: "Second",
    name: "second",
    prompt: "Second brief.",
  });
  const secondProposed = textReply('Proposed session "Second" (task_id: task_second).');
  await enforcer.afterCall({ serverName: "ccd_session", message: secondPropose, reply: secondProposed });

  timer.tick();
  await settle(() => fake.delivered.length === 1);
  expect(fake.delivered).toHaveLength(1);
  expect(fake.delivered[0]?.message).toBe(BRIEF);
  expect(isSameModelId(fake.delivered[0]?.model, CARBON)).toBe(true);
  enforcer.close();
});
