import { expect, test } from "bun:test";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import {
  createWorld,
  decodedValueOf,
  expectCommand,
  makeSeat,
  pollLauncher,
  reportOutcome,
} from "./_pipe-control-world.ts";

/*
 * `setEffort` on a live pipe seat: Desktop's own session settings when the launcher offers them, so Desktop keeps the
 * level; the program alone when it does not; and `unsupported` when the launcher offers neither, so a caller is never
 * told a level was set that nothing took.
 */

test("an effort goes to the seat's own Desktop session when its launcher offers one", async () => {
  const desk = makeSeat("desk", "local_d");
  const world = createWorld([desk]);
  const poll = pollLauncher(world.inputs, desk, ["desktop-set-effort", "pipe-set-effort"]);
  const pending = world.callControl({ seat: desk.seat, action: { kind: "setEffort", effort: "high" } });
  const command = await expectCommand(poll);
  expect(command).toEqual({ id: command.id, kind: "desktopSetEffort", hostSession: "self", effort: "high" });
  await reportOutcome(world.inputs, desk, {
    id: command.id,
    ok: true,
    via: "desktop",
    note: "Effort updated",
  });
  expect(decodedValueOf(await pending)).toMatchObject({
    seat: desk.seat,
    kind: "setEffort",
    effort: "high",
    via: "desktop",
    isPersistedInDesktop: true,
    note: "Effort updated",
  });
});

test("a launcher with only local effort control sets it in the launcher, which Desktop does not keep", async () => {
  const sole = makeSeat("sole", "local_sole");
  const world = createWorld([sole]);
  const poll = pollLauncher(world.inputs, sole, ["pipe-set-effort"]);
  const pending = world.callControl({ seat: sole.seat, action: { kind: "setEffort", effort: "max" } });
  const command = await expectCommand(poll);
  expect(command).toEqual({ id: command.id, kind: "pipeSetEffort", effort: "max" });
  await reportOutcome(world.inputs, sole, { id: command.id, ok: true, via: "pipe", note: "launcher only" });
  expect(decodedValueOf(await pending)).toMatchObject({
    seat: sole.seat,
    kind: "setEffort",
    effort: "max",
    via: "pipe",
    isPersistedInDesktop: false,
  });
});

test("a launcher that offers no effort control is unsupported, and a model switch still works", async () => {
  const old = makeSeat("old", "local_old");
  const world = createWorld([old]);
  const poll = pollLauncher(world.inputs, old, ["pipe-set-model"]);
  const refused = await world.callControl({ seat: old.seat, action: { kind: "setEffort", effort: "low" } });
  expect(decodedValueOf(refused)).toEqual({
    seat: old.seat,
    kind: "setEffort",
    status: "unsupported",
    reason: `pipe seat ${old.seat} launcher does not advertise effort control`,
  });
  const switching = world.callControl({
    seat: old.seat,
    action: { kind: "setModel", model: "claude-opus-4-6" },
  });
  const command = await expectCommand(poll);
  expect(command).toEqual({ id: command.id, kind: "pipeSetModel", model: "claude-opus-4-6" });
  await reportOutcome(world.inputs, old, { id: command.id, ok: true, via: "pipe" });
  expect(decodedValueOf(await switching)).toMatchObject({ seat: old.seat, kind: "setModel", via: "pipe" });
});

test.each([[false], [true]])(
  "an effort write that may still land is a refusal unless the caller opts in (%s)",
  async (shouldReportUncertain) => {
    const sole = makeSeat("sole", "local_sole");
    const world = createWorld([sole]);
    const poll = pollLauncher(world.inputs, sole, ["pipe-set-effort"]);
    const pending = world.callControl({
      seat: sole.seat,
      action: { kind: "setEffort", effort: "high" },
      ...(shouldReportUncertain && { shouldReportUncertain: true as const }),
    });
    const command = await expectCommand(poll);
    const reason = "apply_flag_settings was still being written when 30000 ms ran out; it may still land";
    await reportOutcome(world.inputs, sole, {
      id: command.id,
      ok: false,
      reason,
      errorKind: "uncertain",
    });
    let expected: VerbReply = { kind: "refused", failure: { code: "BACKEND_DENIED", reason } };
    if (shouldReportUncertain) {
      expected = {
        kind: "reply",
        result: { seat: sole.seat, kind: "setEffort", status: "uncertain", reason },
      };
    }
    expect(await pending).toEqual(expected);
  },
);
