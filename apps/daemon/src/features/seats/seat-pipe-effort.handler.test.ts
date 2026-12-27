import { expect, test } from "bun:test";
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

test("effort is persisted only through the seat's own Desktop session; a local-only launcher sets it locally", async () => {
  const desk = makeSeat("desk", "local_d");
  const world = createWorld([desk]);
  for (const [capabilities, effort, via, note, expected] of [
    [
      ["desktop-set-effort", "pipe-set-effort"],
      "high",
      "desktop",
      "Effort updated",
      { kind: "desktopSetEffort", hostSession: "self" },
    ],
    [["pipe-set-effort"], "max", "pipe", "launcher only", { kind: "pipeSetEffort" }],
  ] as const) {
    const poll = pollLauncher(world.inputs, desk, capabilities);
    const pending = world.callControl({ seat: desk.seat, action: { kind: "setEffort", effort } });
    const command = await expectCommand(poll);
    expect(command, via).toEqual({ id: command.id, ...expected, effort });
    await reportOutcome(world.inputs, desk, { id: command.id, ok: true, via, note });
    expect(decodedValueOf(await pending), via).toEqual({
      seat: desk.seat,
      kind: "setEffort",
      effort,
      via,
      note,
      isPersistedInDesktop: via === "desktop",
    });
  }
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
