import { expect, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import {
  createLocalScene,
  hasLineWith,
  initLine,
  MARKER_LINE,
  refuseSwap,
  USER_LINE,
  uuidsOf,
} from "./_pipe-local-control-scene.ts";
import { inScene, SEAT, until } from "./_pipe-scene.ts";
import type { Registration } from "./pipe-run.types.ts";
import { type BegunMessages, watchBegun } from "./pipe-turns-begun.service.ts";

/*
 * The launcher's word to seatd that the program began one of its messages, which is all that tells a `/compact` that
 * runs from a message that waits: the program's own output on one side, and a stand-in seatd on the other.
 */

const OURS = "5eed0000-0000-4000-8000-000000000001";
const DESKTOPS = "de5c0000-0000-4000-8000-000000000001";

function lifecycle(uuid: string, state: string): string {
  return JSON.stringify({
    type: "command_lifecycle",
    ...Object.fromEntries([["command_uuid", uuid]]),
    state,
  });
}

function lineOf(uuid: string): string {
  return JSON.stringify({ type: "user", uuid, message: { role: "user", content: "/compact" } });
}

test("a message begins when the program says it started it, not when it queued or finished it", async () => {
  const seat = await createLocalScene({
    callerLines: [initLine("init-1"), USER_LINE],
    uuid: uuidsOf("t1"),
    start: refuseSwap,
  });
  const begun: string[] = [];
  seat.openTurn.onMessageBegun((uuid) => begun.push(uuid));

  seat.first.say(lifecycle("waiting", "queued"));
  seat.first.say(lifecycle(OURS, "started"));
  seat.first.say(lifecycle("over", "completed"));
  seat.first.say(MARKER_LINE);
  await until(() => hasLineWith(seat.toDesktop, "marker"), "the output was read");

  expect(begun).toEqual([OURS]);
  await seat.finish(seat.first);
});

/** What a daemon is told when the program begins a message of Desktop's, and then one of seatd's twice. */
async function toldOf(hasPipeControl: boolean): Promise<readonly unknown[]> {
  const told: unknown[] = [];
  await inScene({ hasPipeControl, pipeInput: [{ ok: true, result: {} }] }, async ({ daemon, deps }) => {
    const made: Result<SeatdClient, string> = await deps.connect(daemon.root);
    if (!made.ok) {
      throw new Error("the stand-in daemon refused a connection");
    }
    const client = made.value;
    const registration: Registration = {
      plan: { seat: SEAT, token: "tok", argv: [], env: {}, scope: undefined },
      executable: "/opt/claude",
      args: [],
      group: undefined,
      root: daemon.root,
      hostSession: undefined,
      client,
      pid: 1,
      isDone: false,
      isOutageSaid: false,
      hasReplaced: false,
    };
    const says: ((uuid: string) => void)[] = [];
    const begunMessages: BegunMessages = {
      onMessageBegun: (listener: (uuid: string) => void): void => {
        says.push(listener);
      },
    };
    const program = { childId: (): string => "child-1", cancelScope: (): undefined => undefined };
    const onLineGiven = watchBegun(deps, { registration, program, begunMessages });

    onLineGiven(lineOf(OURS));
    for (const uuid of [DESKTOPS, OURS, OURS]) {
      says[0]?.(uuid);
    }
    // One request after another on one connection: the daemon has read the reports once it answers this.
    await client.call("list", { args: {}, read: () => ok(undefined) });
    told.push(...daemon.sent("pipeInput"));
    client.close();
  });
  return told;
}

test("seatd is told once of each message of its own that began, and of none of Desktop's", async () => {
  expect(await toldOf(true)).toEqual([
    expect.objectContaining({ token: "tok", begunMessage: OURS, isControlReport: true }),
  ]);
});

test("a seatd that takes no such report is sent none, since it would hold it as an ask for lines", async () => {
  expect(await toldOf(false)).toEqual([]);
});
