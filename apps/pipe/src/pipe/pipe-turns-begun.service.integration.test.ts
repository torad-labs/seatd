import { expect, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { type FakeSpawnedChild, makeFakeChild } from "./_pipe-fake-child.ts";
import { FIRST_PID, hasLineWith, MARKER_LINE, SECOND_PID } from "./_pipe-local-control-scene.ts";
import { inScene, PLAN, SEAT, until } from "./_pipe-scene.ts";
import type { StandIn } from "./_pipe-stand-in.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import { keepRegistered } from "./pipe-registration.service.ts";
import type { PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";
import { watchBegun } from "./pipe-turns-begun.service.ts";

/*
 * The launcher's word to seatd that the program began one of its messages, which is all that tells a `/compact` that
 * runs from a message that waits: the program's own output on one side, and a stand-in seatd on the other.
 */

const OURS = "5eed0000-0000-4000-8000-000000000001";
const MEANWHILE = "5eed0000-0000-4000-8000-000000000002";
const COMPLETED = "5eed0000-0000-4000-8000-000000000003";
const NEVER_COMPLETED = "5eed0000-0000-4000-8000-000000000004";
const REPLACED = "5eed0000-0000-4000-8000-000000000005";
const DESKTOPS = "de5c0000-0000-4000-8000-000000000001";
const ACCEPTED = { ok: true, result: {} };

/** An answer for each report a test makes of one seatd, which takes them as it gives them. */
function accepts(): (typeof ACCEPTED)[] {
  return [ACCEPTED, ACCEPTED, ACCEPTED, ACCEPTED];
}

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

const IDLE = JSON.stringify({ type: "system", subtype: "session_state_changed", state: "idle" });

interface Told {
  readonly daemon: StandIn;
  readonly deps: PipeRunDeps;
  readonly registration: Registration;
  readonly openTurn: OpenTurnWatch;
  readonly first: FakeSpawnedChild;
  readonly toDesktop: string[];
  onLineGiven(line: string): void;
}

/** A launcher connected to a stand-in seatd, following a program whose output is the test's to say. */
async function withTold(hasPipeControl: boolean, body: (told: Told) => Promise<void>): Promise<void> {
  const script = { hasPipeControl, pipeInput: accepts() };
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
    const toDesktop: string[] = [];
    const stdout = createStdoutRelay((bytes: Uint8Array): void => {
      toDesktop.push(new TextDecoder().decode(bytes));
    });
    const openTurn = createOpenTurnWatch(stdout, { frames: pipeBindings.process.desktop.frames });
    const first = makeFakeChild(FIRST_PID);
    openTurn.attach(first.child);
    const program = { childId: (): string => "child-1", cancelScope: (): undefined => undefined };
    const onLineGiven = watchBegun(deps, { registration, program, begunMessages: openTurn });
    await body({ daemon, deps, registration, openTurn, first, toDesktop, onLineGiven });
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

/** Puts another program in the place of the first, and waits until its output is the one read. */
async function replaceProgram({ openTurn, first, toDesktop }: Told): Promise<void> {
  openTurn.attach(makeFakeChild(SECOND_PID).child, { openingLines: [MARKER_LINE] });
  first.exit();
  await until(() => hasLineWith(toDesktop, "marker"), "the replacement's output is read");
}

test("seatd is told of a message of its own once the program began it, not when it queued it, and of none of Desktop's", async () => {
  await withTold(true, async (told) => {
    told.onLineGiven(lineOf(OURS));
    told.openTurn.onChildLine(lifecycle(OURS, "queued"));
    told.openTurn.onChildLine(lifecycle(DESKTOPS, "started"));
    expect(await reportsSoFar(told)).toEqual([]);
    told.openTurn.onChildLine(lifecycle(OURS, "started"));
    expect(await reportsSoFar(told)).toEqual([
      expect.objectContaining({ token: "tok", begunMessage: OURS, isControlReport: true }),
    ]);
  });
});

test("a seatd that takes no such report is sent none, since it would hold it as an ask for lines", async () => {
  await withTold(false, async (told) => {
    told.onLineGiven(lineOf(OURS));
    told.openTurn.onChildLine(lifecycle(OURS, "started"));
    expect(await reportsSoFar(told)).toEqual([]);
  });
});

test("a seatd that restarts is told again of what still runs, also of what began while it was away, and of nothing that is over", async () => {
  await withTold(true, async (told) => {
    const { daemon, deps, registration, openTurn } = told;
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
    for (const uuid of [COMPLETED, NEVER_COMPLETED, REPLACED, OURS, MEANWHILE]) {
      told.onLineGiven(lineOf(uuid));
    }
    openTurn.onChildLine(lifecycle(COMPLETED, "started"));
    openTurn.onChildLine(lifecycle(COMPLETED, "completed"));
    openTurn.onChildLine(lifecycle(NEVER_COMPLETED, "started"));
    openTurn.onChildLine(IDLE);
    openTurn.onChildLine(lifecycle(REPLACED, "started"));
    await replaceProgram(told);
    openTurn.onChildLine(lifecycle(OURS, "started"));
    const before = await reportsSoFar(told);

    daemon.restart({ hasPipeControl: true, pipeSpawn: PLAN, pipeInput: accepts() });
    await until(() => registration.client === undefined, "the launcher lost seatd");
    openTurn.onChildLine(lifecycle(MEANWHILE, "started"));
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
