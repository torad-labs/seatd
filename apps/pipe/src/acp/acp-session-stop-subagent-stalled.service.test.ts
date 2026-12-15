import { expect, test } from "bun:test";
import {
  CALL,
  listedAfter,
  namedSubagent,
  replyTo,
  requestIdOf,
  STILL_WORKING,
  stopLogs,
} from "./_acp-subagent-stop-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpConnection } from "./acp.types.ts";
import { createAcpChannel } from "./acp-channel.adapter.ts";

/*
 * Desktop's `stop_task` of a subagent whose `agy` has stopped reading. The cancel is written through the real
 * channel to a pipe that never takes it, so the write the stop waits on does not finish. The stop is answered all
 * the same, within its one deadline, and as what it is: a cancel that was not delivered, which ends nothing. The row
 * is listed again at once, and its one end is what ACP confirms of it afterwards. Only the pipe is a fake.
 */

/** The stop's whole deadline, and what an answer within it is held to on a busy host. */
const DEADLINE_MS = 100;
const ANSWER_BOUND_MS = 5000;
/** What a subagent stop says when its cancel had not reached `agy` by the deadline. */
const STOP_NOT_DELIVERED =
  "stop_task: the subagent's cancellation could not be delivered to agy in time, so its end is not " +
  "confirmed and it stays listed until it ends";

interface UnreadPipe {
  readonly send: NonNullable<AcpConnection["notifyFlushed"]>;
  /** Settled once the channel has tried to flush what it wrote. */
  readonly attempted: Promise<void>;
  close(): Promise<void>;
}

/** A real channel to an `agy` that reads nothing: what is written to it is held, and its flush never finishes. */
function unreadPipe(): UnreadPipe {
  const attempted = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<number>();
  const output = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>();
  const exit = Promise.withResolvers<number>();
  const channel = createAcpChannel({
    stdin: {
      write: (): number => 1,
      flush: (): Promise<number> => {
        attempted.resolve();
        return taken.promise;
      },
      end: (): number => 0,
    },
    stdout: output.readable,
    stderr: new Blob([]).stream(),
    exited: exit.promise,
    exitCode: null,
    signalCode: null,
    kill: (): void => exit.resolve(0),
  });
  const { notifyFlushed } = channel;
  if (notifyFlushed === undefined) {
    throw new Error("expected an ACP notification writer");
  }
  return {
    send: notifyFlushed,
    attempted: attempted.promise,
    close: async (): Promise<void> => {
      taken.resolve(0);
      await output.writable.close();
      channel.close();
    },
  };
}

test("a Stop whose cancel agy never takes is answered within the deadline as not delivered: nothing ends, the row is listed again, and its one end is what ACP confirms later", async () => {
  const pipe = unreadPipe();
  const scene = await namedSubagent(DEADLINE_MS, pipe.send);
  try {
    const startedAt = Date.now();
    scene.press("stop-1");
    await pipe.attempted;
    const reply = await replyTo(scene, "stop-1");
    expect(Date.now() - startedAt).toBeLessThan(ANSWER_BOUND_MS);
    // Not a success, and with no code: Desktop lists the row again, and shows why.
    expect(reply).toEqual({ subtype: "error", ...requestIdOf("stop-1"), error: STOP_NOT_DELIVERED });
    expect(listedAfter(scene, "stop-1")).toEqual([scene.row]);
    expect(scene.ends()).toEqual([]);
    // Nothing reached agy: the cancel is still in the pipe.
    expect(scene.cancels()).toEqual([]);

    // The cancel may yet be read, so a report is as likely a question as an end: it ends nothing.
    scene.report("completed");
    scene.works(STILL_WORKING);
    await waitUntil(() => scene.progress().includes(STILL_WORKING), "the subagent working on");
    expect(scene.ends()).toEqual([]);

    scene.confirm("cancelled");
    await waitUntil(() => stopLogs(scene).length > 1, "the late end's line");
    expect(scene.ends()).toEqual(["stopped"]);
    expect(stopLogs(scene)).toEqual([
      `seatd-pipe: stop_task answered (request=stop-1 generation=unknown task=${CALL} owner=subagent outcome=undelivered reply=error)`,
      `seatd-pipe: stop_task settled (request=stop-1 generation=unknown task=${CALL} owner=subagent outcome=told_ended)`,
    ]);
  } finally {
    await pipe.close();
    await scene.finish();
  }
});

test("a Stop pressed again while the first cancel is still not taken joins it: both are answered alike, as not delivered", async () => {
  const pipe = unreadPipe();
  const scene = await namedSubagent(DEADLINE_MS, pipe.send);
  try {
    scene.press("stop-1");
    await pipe.attempted;
    scene.press("stop-2");
    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "error", error: STOP_NOT_DELIVERED });
    expect(await replyTo(scene, "stop-2")).toMatchObject({ subtype: "error", error: STOP_NOT_DELIVERED });
    expect(scene.ends()).toEqual([]);
  } finally {
    await pipe.close();
    await scene.finish();
  }
});
