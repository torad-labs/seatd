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

test("pipeControl setModel Path A routes through a sibling Desktop pipe seat (never self)", async () => {
  const target = makeSeat("target", "local_t");
  const sibling = makeSeat("sibling", "local_s");
  const world = createWorld([target, sibling]);
  const targetPoll = pollLauncher(world.inputs, target, ["desktop-set-model", "pipe-set-model"]);
  const siblingPoll = pollLauncher(world.inputs, sibling, ["desktop-set-model", "pipe-set-model"]);
  const pending = world.callControl({
    seat: target.seat,
    action: { kind: "setModel", model: "claude-antigravity--gem-4-carbon" },
  });
  const command = await expectCommand(siblingPoll);
  expect(command).toEqual({
    id: command.id,
    kind: "desktopSetModel",
    hostSession: "local_t",
    model: "claude-antigravity--gem-4-carbon",
  });
  await reportOutcome(world.inputs, sibling, { id: command.id, ok: true, via: "desktop", note: "Updated" });
  expect(decodedValueOf(await pending)).toMatchObject({
    seat: target.seat,
    kind: "setModel",
    via: "desktop",
    isPersistedInDesktop: true,
    note: "Updated",
  });
  world.inputs.onSeatEnded(target.seat, target.token);
  expect(await targetPoll).toEqual({ ok: true, value: { next: undefined } });
});

test("pipeControl setModel Path A fails over on transport failure but never retries Desktop refusal", async () => {
  const target = makeSeat("target", "local_t");
  const sibA = makeSeat("sib-a", "local_a");
  const sibB = makeSeat("sib-b", "local_b");
  const world = createWorld([target, sibA, sibB]);
  const pollA = pollLauncher(world.inputs, sibA, ["desktop-set-model"]);
  const pollB = pollLauncher(world.inputs, sibB, ["desktop-set-model"]);
  const switched = world.callControl({
    seat: target.seat,
    action: { kind: "setModel", model: "claude-opus-4-6" },
  });
  expect((await expectCommand(pollA)).kind).toBe("desktopSetModel");
  sibA.hasExited = true;
  world.inputs.onSeatEnded(sibA.seat, sibA.token);
  const second = await expectCommand(pollB);
  await reportOutcome(world.inputs, sibB, { id: second.id, ok: true, via: "desktop" });
  expect((await switched).kind).toBe("reply");

  const sibC = makeSeat("sib-c", "local_c");
  world.bySeat.set(sibC.seat, sibC);
  const pollB2 = pollLauncher(world.inputs, sibB, ["desktop-set-model"]);
  const pollC = pollLauncher(world.inputs, sibC, ["desktop-set-model"]);
  const refusedCall = world.callControl({
    seat: target.seat,
    action: { kind: "setModel", model: "bad-model" },
  });
  const cmdB2 = await expectCommand(pollB2);
  await reportOutcome(world.inputs, sibB, {
    id: cmdB2.id,
    ok: false,
    reason: 'Unknown model "bad-model"',
    errorKind: "refused",
  });
  expect(await refusedCall).toEqual({
    kind: "refused",
    failure: { code: "BACKEND_DENIED", reason: 'Unknown model "bad-model"' },
  });
  world.inputs.onSeatEnded(sibC.seat, sibC.token);
  expect(await pollC).toEqual({ ok: true, value: { next: undefined } });
});

test("pipeControl setModel starts no further attempt once its caller has disconnected", async () => {
  const target = makeSeat("target", "local_t");
  const sibA = makeSeat("sib-a", "local_a");
  const sibB = makeSeat("sib-b", "local_b");
  const world = createWorld([target, sibA, sibB]);
  const targetPoll = pollLauncher(world.inputs, target, ["pipe-set-model"]);
  const pollA = pollLauncher(world.inputs, sibA, ["desktop-set-model"]);
  const pollB = pollLauncher(world.inputs, sibB, ["desktop-set-model"]);
  const caller = new AbortController();
  const switched = world.callControl(
    {
      seat: target.seat,
      action: { kind: "setModel", model: "claude-opus-4-6" },
      shouldReportUncertain: true,
    },
    caller.signal,
  );
  expect((await expectCommand(pollA)).kind).toBe("desktopSetModel");
  caller.abort();
  sibA.hasExited = true;
  world.inputs.onSeatEnded(sibA.seat, sibA.token);
  // sib-a took the Desktop call and ended before answering: Desktop may still switch, so the answer is uncertain.
  expect(decodedValueOf(await switched)).toMatchObject({ kind: "setModel", status: "uncertain" });
  world.inputs.onSeatEnded(sibB.seat, sibB.token);
  world.inputs.onSeatEnded(target.seat, target.token);
  expect(await pollB).toEqual({ ok: true, value: { next: undefined } });
  expect(await targetPoll).toEqual({ ok: true, value: { next: undefined } });
});

test("pipeControl setModel Path B falls back to target pipeSetModel when no sibling exists", async () => {
  const sole = makeSeat("sole", "local_sole");
  const world = createWorld([sole]);
  const poll = pollLauncher(world.inputs, sole, ["desktop-set-model", "pipe-set-model"]);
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
