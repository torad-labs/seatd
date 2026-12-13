import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { type PipeReportEvent, pipeReportArgumentsOf } from "@seatd/protocol/verb-pipe-seat";
import { readPipeReportResult, readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { awaitSeatGone } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, refusalOf, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);
const seat = "reviewer";
const launchAt = 10_000;
const assign = { action: "assign", id: "review", seat, goal: "review", criteria: "ci" } as const;
const show = { action: "show", id: assign.id, attempt: 1 } as const;
const report = { ...show, action: "report", artifact: "result" } as const;

function child(): Bun.Subprocess<"pipe", "ignore", "ignore"> {
  const program = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  cleanups.add(async () => {
    if (program.exitCode === null) {
      await program.stdin.end();
      await program.exited;
    }
  });
  return program;
}

async function task(daemon: BootedDaemon, args: JsonObject): Promise<FleetTask> {
  const reply: { task: FleetTask } | { tasks: readonly FleetTask[] } = unwrap(
    await daemon.host.call("fleet", { args, read: readFleetReply }),
  );
  if (!("task" in reply)) {
    throw new Error("expected one task");
  }
  return reply.task;
}

async function notify(daemon: BootedDaemon, token: string, event: PipeReportEvent): Promise<void> {
  unwrap(
    await daemon.host.call("pipeReport", {
      args: pipeReportArgumentsOf({ seat, token, event }),
      read: readPipeReportResult,
    }),
  );
}

async function register(daemon: BootedDaemon, pid: number, previous?: string): Promise<string> {
  const args = {
    seat,
    provider: "/bin/cat",
    workDir: daemon.home.dir,
    extraArgs: [],
    ...(previous !== undefined && { adopt: { pid, token: previous } }),
  };
  const { token } = unwrap(await daemon.host.call("pipeSpawn", { args, read: readPipeSpawnResult }));
  if (previous === undefined) {
    await notify(daemon, token, { kind: "started", pid });
  }
  return token;
}

async function restart(): Promise<{
  readonly daemon: BootedDaemon;
  readonly leader: ReturnType<typeof child>;
  readonly token: string;
  readonly assigned: FleetTask;
}> {
  const home = await rig.freshHome();
  const holder = memoryHolder();
  const first = await rig.bootOver(home, holder);
  const leader = child();
  first.root.clock.advance(launchAt - first.root.clock.now());
  const token = await register(first, leader.pid);
  const assigned = await task(first, assign);
  await first.stop();
  const daemon = await rig.bootOver(home, holder);
  daemon.root.clock.advance(launchAt - daemon.root.clock.now());
  return { daemon, leader, token, assigned };
}

test("a model switch after adoption keeps the same claim and worker reporting rights", async () => {
  const { daemon, leader, token, assigned } = await restart();
  await register(daemon, leader.pid, token);
  const adopted = await task(daemon, show);
  expect(adopted).toMatchObject({ recovery: "reconnected", deliverySeatId: assigned.seatId });
  await notify(daemon, token, { kind: "replacing" });
  await leader.stdin.end();
  await leader.exited;
  const next = child();
  await notify(daemon, token, { kind: "replaced", pid: next.pid });
  expect(unwrap(await daemon.host.list()).seats).toMatchObject([{ id: adopted.seatId, pid: next.pid }]);
  expect(await task(daemon, show)).toMatchObject({ recovery: "reconnected", seatId: adopted.seatId });
  const rival = await daemon.host.call("fleet", { args: { ...assign, id: "other" }, read: readFleetReply });
  expect(refusalOf(rival).error).toBe("BACKEND_DENIED");
  const worker = await daemon.connect(token);
  try {
    expect(unwrap(await worker.call("fleet", { args: report, read: readFleetReply }))).toMatchObject({
      task: { state: "reported", seatId: adopted.seatId },
    });
  } finally {
    worker.close();
  }
});

test("a new registration at the same time and pid cannot inherit an interrupted claim", async () => {
  const { daemon, leader, assigned } = await restart();
  const token = await register(daemon, leader.pid);
  expect(await task(daemon, show)).toMatchObject({ recovery: "replaced", seatId: assigned.seatId });
  const stale = await daemon.host.sendMessage({ seat: assigned.seatId, text: "old brief" });
  expect(refusalOf(stale).error).toBe("UNKNOWN_SEAT");
  const worker = await daemon.connect(token);
  try {
    expect(refusalOf(await worker.call("fleet", { args: report, read: readFleetReply })).error).toBe(
      "PRINCIPAL_DENIED",
    );
  } finally {
    worker.close();
  }
});

test("an adopted worker's observed exit survives a later namesake's exit", async () => {
  const { daemon, leader, token, assigned } = await restart();
  await register(daemon, leader.pid, token);
  const exit = { kind: "exited", code: 0, signal: undefined } as const;
  await leader.stdin.end();
  await leader.exited;
  await notify(daemon, token, exit);
  await awaitSeatGone(daemon, seat, { what: "the adopted worker to exit" });
  const exited = { recovery: "exited", seatId: assigned.seatId };
  expect(await task(daemon, show)).toMatchObject(exited);
  const other = child();
  const otherToken = await register(daemon, other.pid);
  expect((await task(daemon, show)).recovery).toBe("replaced");
  await other.stdin.end();
  await other.exited;
  await notify(daemon, otherToken, exit);
  await awaitSeatGone(daemon, seat, { what: "the namesake to exit" });
  expect(await task(daemon, show)).toMatchObject(exited);
});
