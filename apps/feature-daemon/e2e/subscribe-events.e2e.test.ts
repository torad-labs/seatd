import type { ClientEvent } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { readPipeReportResult, readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { SUBSCRIBE_EVENTS_CAPABILITY } from "@seatd/protocol/verb-subscribe-events";
import { createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";

const cleanups = createCleanups();
const COLLECT_TIMEOUT_MS = 5000;
const PIPE_PID = 77_777;

afterEach(cleanups.runAll);

async function collectUntil(
  iterator: AsyncIterator<ClientEvent>,
  predicate: (collected: readonly ClientEvent[]) => boolean,
): Promise<ClientEvent[]> {
  const collected: ClientEvent[] = [];
  const deadline = Date.now() + COLLECT_TIMEOUT_MS;
  while (!predicate(collected)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`timed out waiting for scoped events; got ${JSON.stringify(collected)}`);
    }
    const next = await Promise.race([
      iterator.next(),
      Bun.sleep(remaining).then(() => ({ done: true as const, value: undefined })),
    ]);
    if (next.done || next.value === undefined) {
      break;
    }
    collected.push(next.value);
  }
  return collected;
}

function expectMonotonicSeq(events: readonly ClientEvent[]): void {
  const seqs: number[] = [];
  for (const event of events) {
    if ("seq" in event && event.seq !== undefined) {
      seqs.push(event.seq);
    }
  }
  expect(seqs.length).toBe(events.length);
  for (let index = 1; index < seqs.length; index += 1) {
    expect((seqs[index] ?? 0) > (seqs[index - 1] ?? 0)).toBe(true);
  }
}

describe("subscribeEvents e2e streaming", () => {
  test("advertises subscribe-events, filters --group, and streams --all with monotonic seq", async () => {
    const daemon = await cleanups.startDaemon();
    expect(daemon.host.hello.capabilities).toContain(SUBSCRIBE_EVENTS_CAPABILITY);

    const allClient = await daemon.connect(daemon.hostToken);
    const groupClient = await daemon.connect(daemon.hostToken);
    cleanups.add(() => {
      allClient.close();
      groupClient.close();
    });
    expect(unwrap(await allClient.subscribeEvents({ scope: "all" }))).toEqual({
      isSubscribed: true,
      scope: "all",
    });
    expect(unwrap(await groupClient.subscribeEvents({ scope: "group", group: "workers" }))).toEqual({
      isSubscribed: true,
      scope: "group",
      group: "workers",
    });

    const allIter = allClient.events()[Symbol.asyncIterator]();
    const groupIter = groupClient.events()[Symbol.asyncIterator]();
    const base = { provider: "claude", workDir: daemon.home.dir };
    unwrap(await daemon.host.start({ seat: "worker-a", group: "workers", ...base }));
    unwrap(await daemon.host.start({ seat: "other-b", ...base }));
    unwrap(await daemon.host.stop("worker-a"));
    unwrap(await daemon.host.stop("other-b"));

    const groupEvents = await collectUntil(groupIter, (events) =>
      events.some((event) => event.kind === "exit" && event.seat === "worker-a"),
    );
    expect(groupEvents.every((event) => event.seat === "worker-a")).toBe(true);
    expect(groupEvents.some((e) => e.kind === "spawned" && e.group === "workers" && e.io === "pty")).toBe(
      true,
    );
    expect(groupEvents.some((event) => event.kind === "exit" && event.activity === "dead")).toBe(true);

    const allEvents = await collectUntil(
      allIter,
      (events) =>
        events.some((event) => event.kind === "exit" && event.seat === "worker-a") &&
        events.some((event) => event.kind === "exit" && event.seat === "other-b"),
    );
    expect(allEvents.some((event) => event.kind === "spawned" && event.seat === "worker-a")).toBe(true);
    expect(allEvents.some((event) => event.kind === "spawned" && event.seat === "other-b")).toBe(true);
    expectMonotonicSeq(allEvents);
  });
});

describe("subscribeEvents e2e attach refusal", () => {
  test("refuses attach tokens with PRINCIPAL_DENIED", async () => {
    const daemon = await cleanups.startDaemon();
    unwrap(
      await daemon.host.start({
        seat: "worker-a",
        provider: "claude",
        workDir: daemon.home.dir,
        group: "workers",
      }),
    );
    const minted = unwrap(await daemon.host.mintAttachToken("worker-a"));
    const attachClient = await daemon.connect(minted.token);
    cleanups.add(() => attachClient.close());

    expect(refusalOf(await attachClient.subscribeEvents({ scope: "all" })).error).toBe("PRINCIPAL_DENIED");
    expect(refusalOf(await attachClient.subscribeEvents({ scope: "group", group: "workers" })).error).toBe(
      "PRINCIPAL_DENIED",
    );
  });
});

describe("subscribeEvents e2e pipe seats", () => {
  test("streams spawned and exit events for pipe seats with io=pipe", async () => {
    const daemon = await cleanups.startDaemon();
    const allClient = await daemon.connect(daemon.hostToken);
    cleanups.add(() => allClient.close());
    unwrap(await allClient.subscribeEvents({ scope: "all" }));
    const allIter = allClient.events()[Symbol.asyncIterator]();

    const plan = unwrap(
      await daemon.host.call("pipeSpawn", {
        args: {
          seat: "pipe-worker",
          provider: `${daemon.home.providerBinDir}/claude`,
          group: "workers",
          workDir: daemon.home.dir,
        },
        read: readPipeSpawnResult,
      }),
    );
    unwrap(
      await daemon.host.call("pipeReport", {
        args: { seat: plan.seat, token: plan.token, event: "started", pid: PIPE_PID },
        read: readPipeReportResult,
      }),
    );
    unwrap(
      await daemon.host.call("pipeReport", {
        args: { seat: plan.seat, token: plan.token, event: "exited", code: 0, signal: null },
        read: readPipeReportResult,
      }),
    );

    const pipeEvents = await collectUntil(allIter, (events) =>
      events.some((event) => event.kind === "exit" && event.seat === "pipe-worker"),
    );
    expect(pipeEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "spawned",
          seat: "pipe-worker",
          group: "workers",
          pid: PIPE_PID,
          io: "pipe",
          activity: "working",
        }),
        expect.objectContaining({
          kind: "exit",
          seat: "pipe-worker",
          group: "workers",
          pid: PIPE_PID,
          io: "pipe",
          activity: "dead",
          exitCode: 0,
        }),
      ]),
    );
  });
});
