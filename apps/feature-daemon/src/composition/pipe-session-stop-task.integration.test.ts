import { expect, test } from "bun:test";
import type { PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { PipeSession, PipeTaskStop } from "#features/messaging/pipe-session.port.ts";
import type { PipeInputs } from "#features/seats/seat-pipe-input.service.ts";
import { HOLDING, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld } from "./_seat-world.ts";
import { createPipeSessionBridge } from "./pipe-session-bridge.ts";

/*
 * What a pipe seat's launcher says beside its asks for lines, as the seat's inbox hears it (34-seat-inbox.md section
 * 14): the program's answer to a stop of one task, and which of seatd's messages it began. The seat service and its
 * launcher lane are the daemon's own; the launcher's asks are the test's.
 */

const TASK = "b1d5ag194";
const MESSAGE = "5eed0000-0000-4000-8000-000000000001";

interface Rig {
  readonly bridge: PipeSession;
  readonly inputs: PipeInputs;
  readonly token: string;
}

async function rigged(): Promise<Rig> {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  const claude = builtInProfileOf("claude");
  return {
    bridge: createPipeSessionBridge({
      seats: world.seats,
      harnessOf: () => claude,
      transcripts: { locate: () => undefined },
      newId: (): string => "1f2e3d4c",
    }),
    inputs: world.seats.pipes.inputs,
    token: seat.plan.token,
  };
}

/** The launcher takes the stop on its ask, and `then` says what it makes of it. */
async function stopWith(rig: Rig, then: (id: string) => void): Promise<PipeTaskStop> {
  const { inputs, token } = rig;
  const asking = inputs.takeInput(SEAT, { token, written: undefined, capabilities: ["stop-task"] });
  const stopping = rig.bridge.stopTask(SEAT, TASK);
  const taken = await asking;
  if (!taken.ok || taken.value.control === undefined) {
    throw new Error("the launcher was handed no command");
  }
  then(taken.value.control.id);
  return await stopping;
}

test("the program's answer is what the stop came to: its yes, its own refusal, or none that came", async () => {
  const rig = await rigged();
  const reporting =
    (outcome: (id: string) => PipeControlOutcome) =>
    (id: string): void => {
      void rig.inputs
        .takeInput(SEAT, {
          token: rig.token,
          written: undefined,
          controlResult: outcome(id),
          isControlReport: true,
        })
        .catch(reportError);
    };
  const refusing = (
    errorKind: "refused" | "uncertain" | "transport",
    reason: string,
  ): ((id: string) => void) => reporting((id) => ({ id, ok: false, reason, errorKind }));

  expect(
    await stopWith(
      rig,
      reporting((id) => ({ id, ok: true, via: "pipe" })),
    ),
  ).toEqual({ kind: "stopped" });
  expect(await stopWith(rig, refusing("refused", "that task cannot be stopped alone"))).toEqual({
    kind: "refused",
    detail: "that task cannot be stopped alone",
  });
  expect(await stopWith(rig, refusing("uncertain", "no answer came"))).toEqual({
    kind: "unconfirmed",
    detail: "no answer came",
  });
  expect(await stopWith(rig, refusing("transport", "the relay is closed"))).toEqual({
    kind: "unsent",
    detail: "the relay is closed",
  });
});

test("a program that ends with the stop in hand leaves it unconfirmed", async () => {
  const rig = await rigged();
  const stopped = await stopWith(rig, () => rig.inputs.onSeatEnded(SEAT, rig.token));
  expect(stopped).toMatchObject({ kind: "unconfirmed", detail: expect.stringContaining("process ended") });
});

test("a stop sent before the launcher first asks waits for it, and reaches a launcher that takes one", async () => {
  const rig = await rigged();
  const { inputs, token } = rig;
  const stopping = rig.bridge.stopTask(SEAT, TASK);
  const taken = await inputs.takeInput(SEAT, { token, written: undefined, capabilities: ["stop-task"] });
  if (!taken.ok || taken.value.control === undefined) {
    throw new Error("the launcher was handed no command");
  }
  const { id } = taken.value.control;
  const controlResult: PipeControlOutcome = { id, ok: true, via: "pipe" };
  await inputs.takeInput(SEAT, { token, written: undefined, controlResult, isControlReport: true });
  expect(await stopping).toEqual({ kind: "stopped" });
});

test("a launcher that takes no such request is asked nothing", async () => {
  const rig = await rigged();
  const asking = rig.inputs.takeInput(SEAT, {
    token: rig.token,
    written: undefined,
    capabilities: ["pipe-set-model"],
  });
  expect(await rig.bridge.stopTask(SEAT, TASK)).toMatchObject({ kind: "unsupported" });
  rig.inputs.onSeatEnded(SEAT, rig.token);
  expect(await asking).toEqual({ ok: true, value: { next: undefined } });
});

test("a message has begun once its launcher says so, never on another process's word or after the seat ended", async () => {
  const { bridge, inputs, token } = await rigged();
  const says = (by: string): ReturnType<PipeInputs["takeInput"]> =>
    inputs.takeInput(SEAT, { token: by, written: undefined, begunMessage: MESSAGE, isControlReport: true });

  await says("the-launch-before");
  expect(bridge.hasBegun(SEAT, MESSAGE)).toBe(false);
  await says(token);
  expect(bridge.hasBegun(SEAT, MESSAGE)).toBe(true);
  expect(bridge.hasBegun(SEAT, "another")).toBe(false);

  inputs.onSeatEnded(SEAT, "the-launch-before");
  expect(bridge.hasBegun(SEAT, MESSAGE)).toBe(true);
  inputs.onSeatEnded(SEAT, token);
  expect(bridge.hasBegun(SEAT, MESSAGE)).toBe(false);
});
