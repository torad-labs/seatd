import { expect, test } from "bun:test";
import { findControlReply } from "./_acp-fake.ts";
import {
  CALL,
  GUIDANCE,
  listedAfter,
  listedNow,
  namedSubagent,
  replyTo,
  requestIdOf,
  STILL_WORKING,
  stopLogs,
  UNTIL_TOLD_MS,
} from "./_acp-subagent-stop-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpConnection } from "./acp.types.ts";
import { createAcpChannel } from "./acp-channel.adapter.ts";

/*
 * Desktop's `stop_task` of a subagent whose `agy` has stopped reading. The cancel is written through the real
 * channel to a pipe that never takes it, so the write the stop waits on does not finish. The stop is answered all
 * the same, within its one deadline, and as what it is: a cancel that was not delivered, which ends nothing. The row
 * is listed again at once, and its one end is what ACP confirms of it afterwards. From the moment the cancel is being
 * written, before anything is known of its delivery, a report the subagent writes ends nothing either: `agy` may
 * read the cancel at any moment, and the report may be a request for guidance. Only the pipe is a fake.
 */

/** The stop's whole deadline, and what an answer within it is held to on a busy host. */
const DEADLINE_MS = 100;
const ANSWER_BOUND_MS = 5000;
/** A deadline long enough that a report written right after the Stop is read well before it comes. */
const UNHURRIED_DEADLINE_MS = 1000;
/** What a subagent stop says when its cancel had not reached `agy` by the deadline. */
const STOP_NOT_DELIVERED =
  "stop_task: the subagent's cancellation could not be delivered to agy in time, so its end is not " +
  "confirmed and it stays listed until it ends";

interface UnreadPipe {
  readonly send: NonNullable<AcpConnection["notifyFlushed"]>;
  /** Settled once the channel has tried to flush what it wrote. */
  readonly attempted: Promise<void>;
  /** `agy` reads again: the pipe takes what was written to it. */
  take(): void;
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
    take: (): void => taken.resolve(0),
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

test("a report read while the cancel is still in the pipe ends nothing: the row stays listed and the stop unanswered, and once agy takes the cancel the stop succeeds on ACP's word alone", async () => {
  const pipe = unreadPipe();
  const scene = await namedSubagent(UNTIL_TOLD_MS, pipe.send);
  try {
    scene.press("stop-1");
    await pipe.attempted;
    // Nothing is known of the cancel's delivery when the subagent's report, marked completed, is read.
    scene.report("completed", GUIDANCE);
    scene.works(STILL_WORKING);
    await waitUntil(() => scene.progress().includes(STILL_WORKING), "the subagent working on");
    expect(scene.progress()).toContain(GUIDANCE);
    expect(scene.ends()).toEqual([]);
    expect(listedNow(scene)).toEqual([scene.row]);
    expect(findControlReply(scene.emitted, "stop-1")).toBeUndefined();
    expect(scene.logs.filter((line) => line.includes("an agy message changed no task"))).toEqual([
      expect.stringContaining("kind=report:completed result=unconfirmed"),
    ]);

    pipe.take();
    // A turn of the loop: the write's end has been taken, as it is before anything `agy` then says can be read.
    await Bun.sleep(0);
    scene.confirm("cancelled");
    expect(await replyTo(scene, "stop-1")).toEqual({
      subtype: "success",
      response: {},
      ...requestIdOf("stop-1"),
    });
    expect(scene.ends()).toEqual(["stopped"]);
  } finally {
    await pipe.close();
    await scene.finish();
  }
});

test("a report read before the deadline of a cancel agy never takes ends nothing: the stop is answered as not delivered with the row still listed, and its one end is what ACP confirms", async () => {
  const pipe = unreadPipe();
  const scene = await namedSubagent(UNHURRIED_DEADLINE_MS, pipe.send);
  try {
    scene.press("stop-1");
    await pipe.attempted;
    // The deadline has not come: the stop has left no mark of how far it got, and the report ends nothing all the same.
    scene.report("completed", GUIDANCE);
    await waitUntil(() => scene.progress().includes(GUIDANCE), "what the report said");
    const said = scene.emitted.findIndex((line) => line.summary === GUIDANCE);
    expect(scene.ends()).toEqual([]);
    expect(listedNow(scene)).toEqual([scene.row]);

    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "error", error: STOP_NOT_DELIVERED });
    // The report was read while the cancel was being written, before the stop was answered.
    expect(said).toBeLessThan(scene.emitted.findIndex((line) => line.type === "control_response"));
    expect(listedAfter(scene, "stop-1")).toEqual([scene.row]);
    expect(scene.ends()).toEqual([]);

    scene.confirm("cancelled");
    await waitUntil(() => scene.ends().length > 0, "the end ACP confirmed");
    expect(scene.ends()).toEqual(["stopped"]);
  } finally {
    await pipe.close();
    await scene.finish();
  }
});
