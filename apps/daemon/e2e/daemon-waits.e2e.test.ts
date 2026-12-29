import { callWaiting } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { objectOf } from "@seatd/protocol/result-field-readers";
import { MAX_WAIT_MS } from "@seatd/protocol/waits";
import type { DaemonExtensions } from "#composition/daemon-root.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  ExtensionCall,
  ExtensionVerb,
  ExtensionWaits,
  VerbExtension,
  WaitEnding,
  WaitOutcome,
} from "#server/verb-extension.port.ts";
import { answerOf, running, seatOf } from "../src/composition/server-world/_waits-world.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, drive, unwrap } from "./_harness.ts";
import { connectRaw } from "./_raw-connection.ts";

/**
 * A waiting verb through the root, over a real socket with sim seats: a test extension's verbs wait on a seat's
 * state, and each ends as the daemon says.
 */

/** A deadline long enough that only the test's own clock turns end it. */
const LONG_DEADLINE_MS = 60_000;
const SHORT_DEADLINE_MS = 5000;

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** What a wait's ending is called in `seen`: `met`, or why it ended. */
function endingOf(outcome: WaitOutcome<unknown>): "met" | WaitEnding {
  if (outcome.kind === "met") {
    return "met";
  }
  return outcome.ending;
}

/**
 * A waiting verb on the seat its `seat` argument names, open to the host on any seat. It records in
 * `seen` that it started waiting, and then how its wait ended.
 */
function seatVerb(
  seen: string[],
  wait: (waits: ExtensionWaits, seat: SeatName) => Promise<JsonObject>,
): ExtensionVerb {
  return {
    access: {
      callers: "everyone",
      attach: "never",
      mode: "observe",
      targetRelations: ["self", "owned-child", "granted"],
    },
    targetOf: (_caller: Principal, args: JsonObject | undefined): SeatName | undefined => seatOf(args),
    parse: (args: JsonObject | undefined): Result<ExtensionCall, string> => {
      const seat = seatOf(args);
      if (seat === undefined) {
        return err("the probe requires a seat");
      }
      return ok({
        wait: async (_caller: Principal, waits: ExtensionWaits): Promise<Result<JsonObject, WireFailure>> => {
          seen.push("start");
          return ok(await wait(waits, seat));
        },
      });
    },
  };
}

/**
 * The test extension, handed to the root where a compiled-in one is built: `waitRunning` waits until the seat
 * runs, `waitExit` until it exits.
 */
function waitingExtensions(seen: string[]): DaemonExtensions {
  const record = (outcome: WaitOutcome<unknown>): JsonObject => {
    seen.push(endingOf(outcome));
    return answerOf(outcome);
  };
  return {
    verbs: [
      (): VerbExtension => ({
        capabilities: ["probe-waits"],
        verbs: new Map<string, ExtensionVerb>([
          [
            "waitRunning",
            seatVerb(seen, async (waits, seat) =>
              record(await waits.seat(seat, (view) => view.state === "running")),
            ),
          ],
          [
            "waitExit",
            seatVerb(seen, async (waits, seat) => {
              const outcome = await waits.seat(seat, (view) => view.state === "exited");
              return { ...record(outcome), state: outcome.view.state };
            }),
          ],
        ]),
      }),
    ],
  };
}

/** Sends a waiting verb as the host, on a connection of its own. */
function hostWait(
  daemon: BootedDaemon,
  request: {
    readonly verb: string;
    readonly args: JsonObject;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<Result<JsonObject, unknown>> {
  return callWaiting(
    { socketPath: daemon.root.config.socketPath, token: daemon.hostToken },
    { ...request, read: objectOf },
  );
}

/** Wait for the extension's starts and endings without turning the daemon clock. */
async function expectTrace(seen: readonly string[], expected: readonly string[]): Promise<void> {
  while (seen.length < expected.length) {
    await Bun.sleep(1);
  }
  expect(seen).toEqual(expected);
}

async function bootWaiting(): Promise<{ readonly daemon: BootedDaemon; readonly seen: string[] }> {
  const seen: string[] = [];
  const daemon = await cleanups.startDaemon({ extensions: waitingExtensions(seen) });
  return { daemon, seen };
}

describe("a waiting verb's waits through the root", () => {
  test("a short deadline, another seat's start and a kill release only their own waiters", async () => {
    const { daemon, seen } = await bootWaiting();
    expect(daemon.host.hello.capabilities.at(-1)).toBe("probe-waits");
    const seat = "waiter";
    unwrap(await daemon.host.spawn({ seat, provider: "claude" }));
    const later = "later";
    const start = running(
      hostWait(daemon, { verb: "waitRunning", args: { seat: later }, timeoutMs: LONG_DEADLINE_MS }),
    );
    const exit = running(hostWait(daemon, { verb: "waitExit", args: { seat }, timeoutMs: MAX_WAIT_MS }));
    const short = running(
      hostWait(daemon, { verb: "waitExit", args: { seat }, timeoutMs: SHORT_DEADLINE_MS }),
    );
    await expectTrace(seen, ["start", "start", "start"]);
    daemon.root.clock.advance(SHORT_DEADLINE_MS - 1);
    unwrap(await daemon.host.alive(seat));
    expect(short.isAnswered()).toBe(false);

    daemon.root.clock.advance(1);
    expect(await short.answer).toEqual({
      ok: true,
      value: { met: false, ending: "deadline", state: "running" },
    });
    expect(unwrap(await daemon.host.list()).seats.map((row) => row.seat)).toEqual([seat]);
    expect(start.isAnswered()).toBe(false);
    expect(exit.isAnswered()).toBe(false);
    unwrap(await daemon.host.spawn({ seat: later, provider: "claude" }));
    expect(unwrap(await start.answer)).toEqual({ met: true });
    expect(unwrap(await daemon.host.alive(seat)).isAlive).toBe(true);
    expect(exit.isAnswered()).toBe(false);
    expect(unwrap(await drive(daemon.root, daemon.host.kill(seat))).isKilled).toBe(true);
    expect(unwrap(await exit.answer)).toEqual({ met: true, state: "exited" });
    expect(seen).toEqual(["start", "start", "start", "deadline", "met", "met"]);
  });
});

describe("what ends a waiting verb's wait through the root", () => {
  test("dropping a caller cancels only its wait; quiesce then refuses the surviving wait without blocking", async () => {
    const { daemon, seen } = await bootWaiting();
    const caller = new AbortController();
    const call = hostWait(daemon, {
      verb: "waitExit",
      args: { seat: "absent" },
      timeoutMs: MAX_WAIT_MS,
      signal: caller.signal,
    });
    const other = running(
      hostWait(daemon, { verb: "waitExit", args: { seat: "absent" }, timeoutMs: MAX_WAIT_MS }),
    );
    await expectTrace(seen, ["start", "start"]);
    caller.abort();
    expect(await call).toEqual({ ok: false, error: { kind: "closed", reason: "the client was closed" } });
    await expectTrace(seen, ["start", "start", "dropped"]);
    expect(other.isAnswered()).toBe(false);

    expect(unwrap(await drive(daemon.root, daemon.host.quiesce())).isQuiesced).toBe(true);
    expect(await other.answer).toEqual({
      ok: false,
      error: {
        kind: "refused",
        error: "BACKEND_DENIED",
        reason: "server is quiescing — waitExit stopped waiting",
      },
    });
    await expectTrace(seen, ["start", "start", "dropped", "quiesced"]);
  });
});

describe("a waiting verb on a shared connection", () => {
  test("a verb sent behind a wait on the same connection is answered after it, as protocol 1's order says", async () => {
    const { daemon } = await bootWaiting();
    const raw = await connectRaw(daemon.root.config.socketPath, daemon.hostToken);
    cleanups.add(() => {
      raw.close();
    });
    raw.send({ verb: "waitExit", args: { seat: "absent", timeoutMs: SHORT_DEADLINE_MS } });
    raw.send({ verb: "alive", args: { seat: "absent" } });
    const replies = drive(daemon.root, Promise.all([raw.nextPayload(), raw.nextPayload()]));
    expect(await replies).toEqual([
      '{"ok":true,"result":{"met":false,"ending":"deadline","state":"absent"}}',
      '{"ok":true,"result":{"alive":false}}',
    ]);
  });
});
