import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readPipeReportResult } from "@seatd/protocol/verb-pipe-seat-results";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { childEnvironment } from "./_cli.ts";
import { claim, meterScene, seat } from "./_fleet-meter.ts";
import { type BootedDaemon, refusalOf, scriptOf, unwrap } from "./_harness.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const desktop = ["CLAUDE_CODE_HOST_SESSION_ID", "local_2c9c7404-6835-4311-8fff-b11ab2550f01"] as const;
const entry = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const user = '{"type":"user","message":{"role":"user","content":"test"}}';
const ask =
  '{"type":"control_request","request_id":"ask","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":"tool","input":{"questions":[{"question":"private words"}]}}}';
const result =
  '{"type":"result","subtype":"success","uuid":"271fd683-d1cd-4f1a-aecf-c8526ab09319","num_turns":2,"result":"private words","usage":{"input_tokens":2,"output_tokens":3}}';

async function untilQuestions(daemon: BootedDaemon, count: number): Promise<JsonObject> {
  return await awaitValue(
    daemon,
    async () => {
      const state = unwrap(
        await daemon.host.call("fleet", { args: { action: "snapshot" }, read: readFleetReply }),
      );
      if ("seats" in state && Array.isArray(state.seats) && state.seats[0]?.questions === count) {
        return state;
      }
    },
    { what: "open questions" },
  );
}

// A real launcher with a local echo program: lines sent in arrive as native output.
test("a final turn arriving after reassignment belongs to the original worker attempt", async () => {
  const daemon = await cleanups.startDaemon({
    harnessProfiles: JSON.stringify([{ provider: "echo", executable: "cat", pipeUsage: "turn" }]),
  });
  const program = "/bin/cat";
  const child = Bun.spawn([process.execPath, entry, "--name", seat, "--", program], {
    env: childEnvironment({ env: [desktop] }, daemon.home.rootDir),
    cwd: daemon.home.dir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const mutate = async (args: JsonObject): Promise<void> => {
    unwrap(await daemon.host.call("fleet", { args, read: readFleetReply }));
  };
  try {
    await untilQuestions(daemon, 0);
    const assignment: JsonObject = { action: "assign", seat, goal: "ref", criteria: "test" };
    await mutate({ ...assignment, id: "first" });
    child.stdin.write(`${user}\n${ask}\n`);
    await child.stdin.flush();
    const blocked = await untilQuestions(daemon, 1);
    expect(JSON.stringify(blocked)).not.toContain("private words");
    expect(blocked).toMatchObject({
      seats: [{ hostSession: desktop[1] }],
      interventions: [{ kind: "observed", seat, questions: 1, approvals: 0 }],
    });
    await mutate({ action: "report", id: "first", attempt: 1, artifact: "sha" });
    await mutate({ ...assignment, id: "second" });
    child.stdin.write(`${result}\n`);
    await child.stdin.flush();
    const closed = await untilQuestions(daemon, 0);
    expect(JSON.stringify(closed)).not.toContain("private words");
    expect(closed.interventions).toMatchObject([{ kind: "observed" }, { kind: "closed" }]);
    expect(closed).toMatchObject({
      seats: [{ tokens: 5 }],
      tasks: [{ id: "first", tokens: 5 }, { id: "second" }],
    });
    expect(closed.tasks).not.toContainEqual(expect.objectContaining({ id: "second", tokens: 5 }));
  } finally {
    await child.stdin.end();
    await child.exited;
  }
});

test("the daemon applies the latest measured budget at dispatch, not at the manager's last read", async () => {
  const { daemon, sample, task } = await meterScene(cleanups);
  const target = { id: "limited", attempt: 1 };
  await task({ ...claim, id: target.id, budgetTokens: 5 });
  await sample({ results: 0, isTurnOpen: true, tokens: 0 });
  await sample({ results: 1, isTurnOpen: false, tokens: 5 });
  const send = { action: "dispatch", ...target, text: "continue" };
  expect(await daemon.host.call("fleet", { args: send, read: readFleetReply })).toMatchObject({
    ok: false,
    error: { kind: "refused", error: "BACKEND_DENIED" },
  });
  expect((await task({ action: "show", ...target })).task).not.toHaveProperty("messageId");
  await task({ action: "approve-budget", ...target, budgetTokens: 6 });
  expect((await task(send)).task).toHaveProperty("messageId");
});

test("a coalesced meter never bills unrelated results to an earlier open task", async () => {
  const { sample, task } = await meterScene(cleanups);
  await task({ ...claim, id: "first" });
  await sample({ results: 0, isTurnOpen: true, humanWaitMs: 0 });
  await task({ action: "report", id: "first", attempt: 1, artifact: "sha" });
  await task({ ...claim, id: "next" });
  const batch = { results: 2, isTurnOpen: true, tokens: 10, humanWaitMs: 80 };
  const close = { results: 3, isTurnOpen: false, tokens: 13, humanWaitMs: 100 };
  await sample(batch);
  await sample(close);
  await sample(batch);
  await sample(close);
  const state = await task({ action: "snapshot" });
  expect(state).toMatchObject({
    seats: [{ tokens: 13, humanWaitMs: 100 }],
    tasks: [{ id: "first" }, { id: "next", tokens: 3, humanWaitMs: 20 }],
  });
  expect(state.tasks).not.toContainEqual(expect.objectContaining({ id: "first", tokens: expect.anything() }));
  expect(state.tasks).not.toContainEqual(
    expect.objectContaining({ id: "first", humanWaitMs: expect.anything() }),
  );
});

test("approval and question time runs once while open, and the whole turn follows its original claim", async () => {
  const { daemon, sample, task } = await meterScene(cleanups);
  await task({ ...claim, id: "first" });
  const approvalMs = 20;
  const overlapMs = 30;
  const start = { results: 2, isTurnOpen: true, approvals: 0, humanWaitMs: 50, tokens: 10, costUsd: 1 };
  await sample({ ...start, isTurnOpen: false });
  await sample(start);
  const { cursor } = await task({ action: "snapshot" });
  if (typeof cursor !== "string") {
    throw new Error("missing cursor");
  }
  await sample({ ...start, approvals: 2 });
  daemon.root.clock.advance(approvalMs);
  const open = await task({ action: "watch", after: cursor, timeoutMs: 0 });
  expect(open.events).toContainEqual(expect.objectContaining({ kind: "approvals" }));
  expect(open).toMatchObject({ seats: [{ approvals: 2, questions: 0, humanWaitMs: 70 }] });
  await sample({ ...start, approvals: 1, questions: 1, humanWaitMs: 70 });
  daemon.root.clock.advance(overlapMs);
  expect(await task({ action: "snapshot" })).toMatchObject({
    seats: [{ approvals: 1, questions: 1, humanWaitMs: 100 }],
  });
  await task({ action: "report", id: "first", attempt: 1, artifact: "sha" });
  await task({ ...claim, id: "second" });
  await sample({ ...start, tokens: 12, costUsd: 1.5, humanWaitMs: 100 });
  daemon.root.clock.advance(approvalMs);
  expect(await task({ action: "snapshot" })).toMatchObject({ seats: [{ humanWaitMs: 100 }] });
  await sample({ ...start, results: 3, isTurnOpen: false, tokens: 15, costUsd: 2, humanWaitMs: 100 });
  const state = await task({ action: "snapshot" });
  expect(state).toMatchObject({
    interventions: [
      { kind: "observed", approvals: 2, questions: 0 },
      { kind: "changed", approvals: 1, questions: 1 },
      { kind: "closed", approvals: 0, questions: 0 },
    ],
    seats: [{ approvals: 0, questions: 0, humanWaitMs: 100, tokens: 15, costUsd: 2 }],
    tasks: [{ id: "first", humanWaitMs: 50, tokens: 5, costUsd: 1 }, { id: "second" }],
  });
  expect(state.tasks).not.toContainEqual(
    expect.objectContaining({ id: "second", humanWaitMs: expect.anything() }),
  );
});

test("a claim made mid-turn starts earning wait time only on its own turn, even without token usage", async () => {
  const { task, sample } = await meterScene(cleanups);
  const unmetered = { isMetered: false, approvals: 0 };
  await sample({ ...unmetered, isTurnOpen: true, results: 0, humanWaitMs: 0 });
  await task({ ...claim, id: "late" });
  await sample({ ...unmetered, isTurnOpen: true, results: 0, approvals: 1, humanWaitMs: 10 });
  await sample({ ...unmetered, isTurnOpen: false, results: 1, humanWaitMs: 40 });
  await sample({ ...unmetered, isTurnOpen: true, results: 1, humanWaitMs: 40 });
  await sample({ ...unmetered, isTurnOpen: true, results: 1, humanWaitMs: 65 });
  const pending = await task({ action: "snapshot" });
  expect(pending.tasks).not.toContainEqual(expect.objectContaining({ humanWaitMs: expect.anything() }));
  await sample({ ...unmetered, isTurnOpen: false, results: 2, humanWaitMs: 65 });
  expect(await task({ action: "snapshot" })).toMatchObject({
    seats: [{ humanWaitMs: 65, tokens: null }],
    tasks: [{ id: "late", humanWaitMs: 25 }],
  });
});

test("a subagent's prompt left open by one task charges its wait to neither that task nor the next", async () => {
  const { task, sample } = await meterScene(cleanups);
  await task({ ...claim, id: "asker" });
  await sample({ results: 0, isTurnOpen: true, approvals: 0, humanWaitMs: 0, tokens: 0 });
  await sample({ results: 0, isTurnOpen: true, approvals: 1, humanWaitMs: 0, tokens: 0 });
  await sample({ results: 1, isTurnOpen: false, approvals: 1, humanWaitMs: 10, tokens: 5 });
  await task({ action: "report", id: "asker", attempt: 1, artifact: "sha" });
  await task({ ...claim, id: "next" });
  await sample({ results: 1, isTurnOpen: true, approvals: 1, humanWaitMs: 30, tokens: 5 });
  await sample({ results: 2, isTurnOpen: false, approvals: 1, humanWaitMs: 600, tokens: 12 });
  const state = await task({ action: "snapshot" });
  expect(state).toMatchObject({
    seats: [{ approvals: 1, humanWaitMs: 600 }],
    tasks: [
      { id: "asker", tokens: 5, humanWaitMs: 10 },
      { id: "next", tokens: 7 },
    ],
  });
  expect(state.tasks).not.toContainEqual(
    expect.objectContaining({ id: "next", humanWaitMs: expect.anything() }),
  );
});

test("unmeasured counters stay unknown and invalid counts or prompt content are refused", async () => {
  const { daemon, registration, sample, task } = await meterScene(cleanups);
  const legacy = { isTurnOpen: false, results: 0 };
  await sample(legacy);
  for (const invalid of [
    { approvals: -1 },
    { approvals: "1" },
    { humanWaitMs: 1.5 },
    { humanWaitMs: Number.MAX_SAFE_INTEGER + 1 },
    { prompt: "private words" },
  ]) {
    const reply = await daemon.host.call("fleetMeter", {
      args: { ...registration, ...legacy, ...invalid },
      read: readPipeReportResult,
    });
    expect(refusalOf(reply).error).toBe("MALFORMED");
  }
  const state = await task({ action: "snapshot" });
  expect(state).toMatchObject({ seats: [{ approvals: null, humanWaitMs: null, questions: 0 }] });
  expect(JSON.stringify(state)).not.toContain("private words");
});

test("the fleet carries status evidence without refreshing its age or sharing screen content", async () => {
  const daemon = await cleanups.startDaemon({ scriptFor: scriptOf(["private words\\r\\n"]) });
  unwrap(await daemon.host.spawn({ seat, provider: "sh" }));
  unwrap(await daemon.host.write({ seat, bytes: "go" }));
  const status = unwrap(await daemon.host.status(seat));
  const { activity } = status;
  if (activity?.evidence === undefined) {
    throw new Error("missing status evidence");
  }
  const afterReadingMs = 10;
  daemon.root.clock.advance(afterReadingMs);
  const state = unwrap(
    await daemon.host.call("fleet", { args: { action: "snapshot" }, read: readFleetReply }),
  );
  expect(state).toMatchObject({
    seats: [{ activity: activity.evidence.state, observedAt: activity.observedAt, source: activity.source }],
  });
  expect(JSON.stringify(state)).not.toContain("private words");
});
