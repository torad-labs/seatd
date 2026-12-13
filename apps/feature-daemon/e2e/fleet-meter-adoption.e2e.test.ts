import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import { pipeReportArgumentsOf } from "@seatd/protocol/verb-pipe-seat";
import { readPipeReportResult } from "@seatd/protocol/verb-pipe-seat-results";
import { createCleanups } from "./_cleanups.ts";
import { adopt, claim, launchChild, meterClient, meterScene, seat } from "./_fleet-meter.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

test("an open turn replayed on adoption stays seat-only until the next turn starts", async () => {
  const rig = memoryHolderRig(cleanups);
  const home = await rig.freshHome();
  const holder = memoryHolder();
  const first = await meterScene(cleanups, await rig.bootOver(home, holder));
  const next = { id: "next", attempt: 1 };
  const open = { results: 0, isTurnOpen: true, approvals: 0, humanWaitMs: 0 };
  await first.task({ ...claim, id: "first" });
  await first.sample(open);
  await first.task({ action: "report", id: "first", attempt: 1, artifact: "sha" });
  await first.task({ ...claim, id: next.id, budgetTokens: 3 });
  await first.daemon.stop();

  const daemon = await rig.bootOver(home, holder);
  const { sample, task } = await adopt(daemon, first.registration);
  await sample({ ...open, questions: 1, humanWaitMs: 10 });
  await sample({ ...open, questions: 2, humanWaitMs: 20 });
  // This one snapshot closes the old prompt and opens the next claim's turn.
  const boundary = { ...open, results: 1, tokens: 10, costUsd: 2, humanWaitMs: 30 };
  await sample(boundary);
  const snapshot = await task({ action: "snapshot" });
  expect(snapshot).toMatchObject({
    seats: [{ tokens: 10, costUsd: 2, humanWaitMs: 30 }],
    interventions: [{ kind: "observed" }, { kind: "changed" }, { kind: "closed" }],
    tasks: [{ id: "first" }, { ...next, recovery: "reconnected" }],
  });
  for (const field of ["tokens", "costUsd", "humanWaitMs"]) {
    expect(snapshot.tasks).not.toContainEqual(expect.objectContaining({ [field]: expect.anything() }));
  }
  const work = { action: "work", ...next };
  await task(work);
  await sample({ ...boundary, approvals: 1 });
  await sample({ ...boundary, results: 2, isTurnOpen: false, tokens: 13, costUsd: 3, humanWaitMs: 45 });
  expect((await task({ action: "show", ...next })).task).toMatchObject({
    tokens: 3,
    costUsd: 1,
    humanWaitMs: 15,
  });
  expect(refusalOf(await daemon.host.call("fleet", { args: work, read: readFleetReply })).error).toBe(
    "BACKEND_DENIED",
  );
  await daemon.stop();
  const reopened = await rig.bootOver(home, holder);
  const history = unwrap(
    await reopened.host.call("fleet", { args: { action: "snapshot" }, read: readFleetReply }),
  );
  expect(history.interventions).toEqual([
    expect.objectContaining({ kind: "observed", approvals: 1 }),
    expect.objectContaining({ kind: "closed" }),
  ]);
});

test("an unmanaged prompt arriving with a managed result stays out of durable history", async () => {
  const rig = memoryHolderRig(cleanups);
  const home = await rig.freshHome();
  const holder = memoryHolder();
  const first = await meterScene(cleanups, await rig.bootOver(home, holder));
  const open = { results: 0, isTurnOpen: true, approvals: 0 };
  await first.sample(open);
  await first.daemon.stop();
  const daemon = await rig.bootOver(home, holder);
  const { registration, sample, task } = await adopt(daemon, first.registration);
  // The manager can claim even before the launcher publishes its registration snapshot.
  await task({ ...claim, id: "first" });
  await sample(open);
  await sample({ results: 1, isTurnOpen: false, approvals: 0, tokens: 10 });
  expect((await task({ action: "show", id: "first", attempt: 1 })).task).not.toHaveProperty("tokens");

  // A new leader in this same episode is a fresh launch, not a second adoption.
  const pid = launchChild(cleanups);
  for (const event of [{ kind: "replacing" }, { kind: "replaced", pid }] as const) {
    unwrap(
      await daemon.host.call("pipeReport", {
        args: pipeReportArgumentsOf({ seat, token: registration.token, event }),
        read: readPipeReportResult,
      }),
    );
  }
  const replacement = meterClient(daemon, { ...registration, pid });
  await replacement.sample({ ...open, results: 1, tokens: 10 });
  await task({ action: "report", id: "first", attempt: 1, artifact: "sha" });
  await replacement.sample({ results: 2, isTurnOpen: true, approvals: 1, tokens: 15 });
  expect(await task({ action: "snapshot" })).toMatchObject({
    interventions: [{ kind: "observed", approvals: 1 }],
    tasks: [{ id: "first", tokens: 5 }],
  });
  await daemon.stop();
  const reopened = await rig.bootOver(home, holder);
  const history = unwrap(
    await reopened.host.call("fleet", { args: { action: "snapshot" }, read: readFleetReply }),
  );
  expect(history.interventions).toEqual([]);
});
