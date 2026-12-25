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
import { inScene, PLAN, SEAT, until } from "./_pipe-scene.ts";
import type { StandIn } from "./_pipe-stand-in.ts";
import { keepRegistered } from "./pipe-registration.service.ts";
import type { PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { type BegunMessages, watchBegun } from "./pipe-turns-begun.service.ts";

/*
 * The launcher's word to seatd that the program began one of its messages, which is all that tells a `/compact` that
 * runs from a message that waits: the program's own output on one side, and a stand-in seatd on the other.
 */

const OURS = "5eed0000-0000-4000-8000-000000000001";
const FINISHED = "5eed0000-0000-4000-8000-000000000002";
const MEANWHILE = "5eed0000-0000-4000-8000-000000000003";
const DESKTOPS = "de5c0000-0000-4000-8000-000000000001";
const ACCEPTED = { ok: true, result: {} };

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

test("a message begins when the program says it started it and is over when it says so, not when it queued it", async () => {
  const seat = await createLocalScene({
    callerLines: [initLine("init-1"), USER_LINE],
    uuid: uuidsOf("t1"),
    start: refuseSwap,
  });
  const said: string[][] = [];
  seat.openTurn.onMessageSaid((uuid, state) => said.push([uuid, state]));

  seat.first.say(lifecycle("waiting", "queued"));
  seat.first.say(lifecycle(OURS, "started"));
  seat.first.say(lifecycle("done", "completed"));
  seat.first.say(MARKER_LINE);
  await until(() => hasLineWith(seat.toDesktop, "marker"), "the output was read");

  expect(said).toEqual([
    [OURS, "begun"],
    ["done", "over"],
  ]);
  await seat.finish(seat.first);
});

type Says = (uuid: string, state: "begun" | "over") => void;

interface Told {
  readonly daemon: StandIn;
  readonly deps: PipeRunDeps;
  readonly registration: Registration;
  readonly says: Says;
  onLineGiven(line: string): void;
}

/** A launcher connected to a stand-in seatd, with the program's word on each message the test's to say. */
async function withTold(hasPipeControl: boolean, body: (told: Told) => Promise<void>): Promise<void> {
  const script = { hasPipeControl, pipeInput: [ACCEPTED, ACCEPTED] };
  await inScene(script, async ({ daemon, deps }) => {
    const registration: Registration = {
      plan: { seat: SEAT, token: "tok", argv: [], env: {}, scope: undefined },
      executable: "/opt/claude",
      args: [],
      group: undefined,
      root: daemon.root,
      hostSession: undefined,
      client: await connected(deps, daemon.root),
      pid: 1,
      isDone: false,
      isOutageSaid: false,
      hasReplaced: false,
    };
    const listeners: Says[] = [];
    const begunMessages: BegunMessages = {
      onMessageSaid: (listener: Says): void => {
        listeners.push(listener);
      },
    };
    const program = { childId: (): string => "child-1", cancelScope: (): undefined => undefined };
    const onLineGiven = watchBegun(deps, { registration, program, begunMessages });
    const says = (uuid: string, state: "begun" | "over"): void => listeners[0]?.(uuid, state);
    await body({ daemon, deps, registration, says, onLineGiven });
    registration.isDone = true;
    registration.client?.close();
  });
}

async function connected(deps: PipeRunDeps, root: string): Promise<SeatdClient> {
  const made: Result<SeatdClient, string> = await deps.connect(root);
  if (!made.ok) {
    throw new Error("the stand-in daemon refused a connection");
  }
  return made.value;
}

/** What the daemon was told so far: one connection answers in order, so it read every report once it answers this. */
async function reportsSoFar({ daemon, registration }: Told): Promise<readonly unknown[]> {
  await registration.client?.call("list", { args: {}, read: () => ok(undefined) });
  return daemon.sent("pipeInput");
}

test("seatd is told once of each message of its own that began, and of none of Desktop's", async () => {
  await withTold(true, async (told) => {
    told.onLineGiven(lineOf(OURS));
    for (const uuid of [DESKTOPS, OURS, OURS]) {
      told.says(uuid, "begun");
    }
    expect(await reportsSoFar(told)).toEqual([
      expect.objectContaining({ token: "tok", begunMessage: OURS, isControlReport: true }),
    ]);
  });
});

test("a seatd that takes no such report is sent none, since it would hold it as an ask for lines", async () => {
  await withTold(false, async (told) => {
    told.onLineGiven(lineOf(OURS));
    told.says(OURS, "begun");
    expect(await reportsSoFar(told)).toEqual([]);
  });
});

test("a seatd that restarts is told again of what still runs, also of what began while it was away", async () => {
  await withTold(true, async (told) => {
    const { daemon, deps, registration, says } = told;
    const isUp = Promise.withResolvers<void>();
    const keeping = keepRegistered(
      {
        ...deps,
        connect: async (root: string | undefined): ReturnType<PipeRunDeps["connect"]> => {
          await isUp.promise;
          return await deps.connect(root);
        },
      },
      registration,
    );
    for (const uuid of [FINISHED, OURS, MEANWHILE]) {
      told.onLineGiven(lineOf(uuid));
    }
    says(FINISHED, "begun");
    says(FINISHED, "over");
    says(OURS, "begun");
    const before = await reportsSoFar(told);

    daemon.restart({ hasPipeControl: true, pipeSpawn: PLAN, pipeInput: [ACCEPTED, ACCEPTED] });
    await until(() => registration.client === undefined, "the launcher lost seatd");
    says(MEANWHILE, "begun");
    isUp.resolve();
    await until(() => registration.client !== undefined, "the seat was registered again");

    const after = (await reportsSoFar(told)).slice(before.length);
    expect(after).toEqual([
      expect.objectContaining({ begunMessage: OURS }),
      expect.objectContaining({ begunMessage: MEANWHILE }),
    ]);
    registration.isDone = true;
    registration.client?.close();
    await keeping;
  });
});
