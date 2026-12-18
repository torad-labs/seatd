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

test("a model switch goes to the target's own Desktop connection, never another seat", async () => {
  const target = makeSeat("target", "local_t");
  const sibling = makeSeat("sibling", "local_s");
  const world = createWorld([target, sibling]);
  const targetPoll = pollLauncher(world.inputs, target, ["desktop-set-model", "pipe-set-model"]);
  const siblingPoll = pollLauncher(world.inputs, sibling, ["desktop-set-model", "pipe-set-model"]);
  const pending = world.callControl({
    seat: target.seat,
    action: { kind: "setModel", model: "claude-antigravity--gem-4-carbon" },
  });
  const command = await expectCommand(targetPoll);
  expect(command).toEqual({
    id: command.id,
    kind: "desktopSetModel",
    hostSession: "self",
    model: "claude-antigravity--gem-4-carbon",
  });
  await reportOutcome(world.inputs, target, { id: command.id, ok: true, via: "desktop", note: "Updated" });
  expect(decodedValueOf(await pending)).toMatchObject({
    seat: target.seat,
    kind: "setModel",
    via: "desktop",
    isPersistedInDesktop: true,
    note: "Updated",
  });
  world.inputs.onSeatEnded(sibling.seat, sibling.token);
  expect(await siblingPoll).toEqual({ ok: true, value: { next: undefined } });
});

test("a launcher with only local model control switches locally", async () => {
  const sole = makeSeat("sole", "local_sole");
  const world = createWorld([sole]);
  const poll = pollLauncher(world.inputs, sole, ["pipe-set-model"]);
  const pending = world.callControl({
    seat: sole.seat,
    action: { kind: "setModel", model: "claude-sonnet-4-6" },
  });
  const command = await expectCommand(poll);
  expect(command).toEqual({ id: command.id, kind: "pipeSetModel", model: "claude-sonnet-4-6" });
  await reportOutcome(world.inputs, sole, { id: command.id, ok: true, via: "pipe", note: "pipe-only" });
  expect(decodedValueOf(await pending)).toEqual({
    seat: sole.seat,
    kind: "setModel",
    model: "claude-sonnet-4-6",
    via: "pipe",
    isPersistedInDesktop: false,
    note: "pipe-only",
  });
});

test("pipeControl returns unsupported for terminal seats and old launchers, UNKNOWN_SEAT for missing", async () => {
  const desk = makeSeat("desk", "local_d");
  const term = makeSeat("term", undefined, false);
  const world = createWorld([desk, term]);
  const denyTerm = await world.callControl({
    seat: term.seat,
    action: { kind: "answerQuestion", deny: true },
  });
  expect(decodedValueOf(denyTerm)).toEqual({
    seat: term.seat,
    kind: "answerQuestion",
    status: "unsupported",
    reason: "seat term is not a pipe seat",
  });
  const missing = await world.callControl({
    seat: "ghost",
    action: { kind: "setModel", model: "claude-opus-4-6" },
  });
  expect(missing).toEqual({
    kind: "refused",
    failure: { code: "UNKNOWN_SEAT", reason: "seat ghost is not running" },
  });
  await world.inputs.takeInput(desk.seat, { token: desk.token, written: undefined, unwritten: "x" });
  const oldDesk = await world.callControl({
    seat: desk.seat,
    action: { kind: "answerQuestion", deny: true },
  });
  expect(decodedValueOf(oldDesk)).toEqual({
    seat: desk.seat,
    kind: "answerQuestion",
    status: "unsupported",
    reason: "pipe seat desk launcher does not advertise answer-question",
  });
});

test("pipeControl routes answerQuestion directly and preserves answered / not-pending", async () => {
  const desk = makeSeat("desk", "local_d");
  const world = createWorld([desk]);
  const poll1 = pollLauncher(world.inputs, desk, ["answer-question"]);
  const ansCall = world.callControl({
    seat: desk.seat,
    action: { kind: "answerQuestion", toolUseId: "toolu_1", answers: { question: "A" } },
  });
  const cmd1 = await expectCommand(poll1);
  expect(cmd1).toEqual({
    id: cmd1.id,
    kind: "answerQuestion",
    toolUseId: "toolu_1",
    answers: { question: "A" },
  });
  const nextPoll = pollLauncher(world.inputs, desk, ["answer-question"]);
  await reportOutcome(world.inputs, desk, {
    id: cmd1.id,
    ok: true,
    requestId: "req-42",
    toolUseId: "toolu_1",
    behavior: "allow",
  });
  expect(decodedValueOf(await ansCall)).toEqual({
    seat: desk.seat,
    kind: "answerQuestion",
    status: "answered",
    requestId: "req-42",
    toolUseId: "toolu_1",
    behavior: "allow",
  });
  const missingCall = world.callControl({
    seat: desk.seat,
    action: { kind: "answerQuestion", toolUseId: "toolu_missing", deny: true },
  });
  const cmd2 = await expectCommand(nextPoll);
  expect(cmd2).toEqual({ id: cmd2.id, kind: "answerQuestion", toolUseId: "toolu_missing", deny: true });
  const reason = 'no pending AskUserQuestion matching toolUseId "toolu_missing"';
  await reportOutcome(world.inputs, desk, { id: cmd2.id, ok: false, reason, errorKind: "not-pending" });
  expect(decodedValueOf(await missingCall)).toEqual({
    seat: desk.seat,
    kind: "answerQuestion",
    status: "not-pending",
    reason,
  });
});

test.each([[false], [true]])(
  "setModel preserves a v0.1.0 refusal unless the caller opts in (%s)",
  async (shouldReportUncertain) => {
    const desk = makeSeat("desk", "local_d");
    const world = createWorld([desk]);
    const poll = pollLauncher(world.inputs, desk, ["pipe-set-model"]);
    const switchCall = world.callControl({
      seat: desk.seat,
      action: { kind: "setModel", model: "claude-opus-4-6" },
      ...(shouldReportUncertain && { shouldReportUncertain: true as const }),
    });
    const toSwitch = await expectCommand(poll);
    const reason = "writing set_model to the program failed part way; the switch may still take effect";
    await reportOutcome(world.inputs, desk, {
      id: toSwitch.id,
      ok: false,
      reason,
      errorKind: "uncertain",
    });
    let expected: VerbReply = { kind: "refused", failure: { code: "BACKEND_DENIED", reason } };
    if (shouldReportUncertain) {
      expected = {
        kind: "reply",
        result: { seat: desk.seat, kind: "setModel", status: "uncertain", reason },
      };
    }
    expect(await switchCall).toEqual(expected);
  },
);

test.each([[false], [true]])(
  "answerQuestion preserves a v0.1.0 refusal unless the caller opts in (%s)",
  async (shouldReportUncertain) => {
    const desk = makeSeat("desk", "local_d");
    const world = createWorld([desk]);
    const poll = pollLauncher(world.inputs, desk, ["answer-question"]);
    const answerCall = world.callControl({
      seat: desk.seat,
      action: { kind: "answerQuestion", deny: true },
      ...(shouldReportUncertain && { shouldReportUncertain: true as const }),
    });
    const toAnswer = await expectCommand(poll);
    const reason =
      "the answer was still being written to the program when 7000 ms ran out; it may still land";
    await reportOutcome(world.inputs, desk, {
      id: toAnswer.id,
      ok: false,
      reason,
      errorKind: "uncertain",
    });
    let expected: VerbReply = { kind: "refused", failure: { code: "BACKEND_DENIED", reason } };
    if (shouldReportUncertain) {
      expected = {
        kind: "reply",
        result: { seat: desk.seat, kind: "answerQuestion", status: "uncertain", reason },
      };
    }
    expect(await answerCall).toEqual(expected);
  },
);
