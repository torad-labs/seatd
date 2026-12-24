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

test("no failed model switch reroutes to a sibling or local program, and each failure belongs to its own command", async () => {
  const target = makeSeat("target", "local_t");
  const sibling = makeSeat("sibling", "local_s");
  const world = createWorld([target, sibling]);
  const unrelated = pollLauncher(world.inputs, sibling, ["desktop-set-model"]);
  const ids = new Set<string>();
  const reason = "Desktop did not confirm the change";
  const denied = { kind: "refused", failure: { code: "BACKEND_DENIED", reason } } as const;
  for (const [errorKind, expected] of [
    [
      "uncertain",
      { kind: "reply", result: { seat: target.seat, kind: "setModel", status: "uncertain", reason } },
    ],
    ["refused", denied],
    ["transport", denied],
  ] as const) {
    const poll = pollLauncher(world.inputs, target, ["desktop-set-model", "pipe-set-model"]);
    const result = world.callControl({ seat: target.seat, action: ACTION, shouldReportUncertain: true });
    const command = await expectCommand(poll);
    expect(command, errorKind).toEqual({
      id: command.id,
      kind: "desktopSetModel",
      hostSession: "self",
      model: MODEL,
    });
    expect(ids.has(command.id), errorKind).toBe(false);
    ids.add(command.id);
    await reportOutcome(world.inputs, target, { id: command.id, ok: false, errorKind, reason });
    expect(await result, errorKind).toEqual(expected);
  }
  world.inputs.onSeatEnded(sibling.seat, sibling.token);
  expect(await unrelated).toEqual({ ok: true, value: { next: undefined } });
});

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
