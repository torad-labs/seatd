import { expect, test } from "bun:test";
import {
  createWorld,
  decodedValueOf,
  expectCommand,
  makeSeat,
  pollLauncher,
  reportOutcome,
} from "./_pipe-control-world.ts";

const MODEL = "claude-opus-4-6";
const ACTION = { kind: "setModel", model: MODEL } as const;

test.each(["uncertain", "refused", "transport"] as const)(
  "a %s result never reroutes to another Desktop or the local program",
  async (errorKind) => {
    const target = makeSeat("target", "local_t");
    const sibling = makeSeat("sibling", "local_s");
    const world = createWorld([target, sibling]);
    const poll = pollLauncher(world.inputs, target, ["desktop-set-model", "pipe-set-model"]);
    const unrelated = pollLauncher(world.inputs, sibling, ["desktop-set-model"]);
    const result = world.callControl({ seat: target.seat, action: ACTION, shouldReportUncertain: true });
    const command = await expectCommand(poll);
    expect(command).toMatchObject({ kind: "desktopSetModel", hostSession: "self", model: MODEL });
    const reason = "Desktop did not confirm the change";
    await reportOutcome(world.inputs, target, { id: command.id, ok: false, errorKind, reason });
    let expected: object = { kind: "refused", failure: { code: "BACKEND_DENIED", reason } };
    if (errorKind === "uncertain") {
      expected = { kind: "reply", result: { kind: "setModel", status: "uncertain", reason } };
    }
    expect(await result).toMatchObject(expected);
    world.inputs.onSeatEnded(sibling.seat, sibling.token);
    expect(await unrelated).toEqual({ ok: true, value: { next: undefined } });
  },
);

test("a caller gone before dispatch cannot switch the session", async () => {
  const target = makeSeat("target", "local_t");
  const world = createWorld([target]);
  const poll = pollLauncher(world.inputs, target, ["desktop-set-model"]);
  const result = await world.callControl({ seat: target.seat, action: ACTION }, AbortSignal.abort());
  expect(result).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
  world.inputs.onSeatEnded(target.seat, target.token);
  expect(await poll).toEqual({ ok: true, value: { next: undefined } });
});

test("a target that disappears after taking the switch leaves an uncertain result", async () => {
  const target = makeSeat("target", "local_t");
  const world = createWorld([target]);
  const poll = pollLauncher(world.inputs, target, ["desktop-set-model"]);
  const result = world.callControl({ seat: target.seat, action: ACTION, shouldReportUncertain: true });
  expect(await expectCommand(poll)).toMatchObject({ kind: "desktopSetModel" });
  target.hasExited = true;
  world.inputs.onSeatEnded(target.seat, target.token);
  expect(decodedValueOf(await result)).toMatchObject({ status: "uncertain" });
});
