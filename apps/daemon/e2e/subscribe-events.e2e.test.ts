import type { ClientEvent } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { readPipeReportResult, readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";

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
