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
import { PIPE_GONE_AFTER_MS, PIPE_HOLD_MS } from "./seat-pipe-input.service.ts";
import { PIPE_FIRST_TARGET_WAIT_MS } from "./seat-pipe-input-targets.service.ts";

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

test("a control sent while the launcher is not asking waits for its next ask, then runs once", async () => {
  const desk = makeSeat("desk", "local_d");
  for (const [capability, action, kind] of [
    ["pipe-set-model", { kind: "setModel", model: "claude-opus-4-6" }, "pipeSetModel"],
    ["pipe-set-effort", { kind: "setEffort", effort: "high" }, "pipeSetEffort"],
    ["answer-question", { kind: "answerQuestion", toolUseId: "t", deny: true }, "answerQuestion"],
  ] as const) {
    for (const moment of ["starting", "silent"]) {
      const world = createWorld([desk]);
      if (moment === "silent") {
        const before = pollLauncher(world.inputs, desk, [capability]);
        world.clock.advance(PIPE_HOLD_MS);
        await before;
        world.clock.advance(PIPE_GONE_AFTER_MS + 1);
      }
      const pending = world.callControl({ seat: desk.seat, action });
      world.clock.advance(PIPE_FIRST_TARGET_WAIT_MS + 1);
      const poll = pollLauncher(world.inputs, desk, [capability]);
      const command = await expectCommand(poll);
      expect(command.kind, `${moment} ${kind}`).toBe(kind);
      const next = pollLauncher(world.inputs, desk, [capability]);
      const done = { id: command.id, ok: true, requestId: "r", toolUseId: "t", behavior: "deny" } as const;
      await reportOutcome(world.inputs, desk, done);
      expect((await pending).kind, `${moment} ${kind}`).toBe("reply");
      world.clock.advance(PIPE_HOLD_MS);
      expect(await next, `${moment} ${kind}`).toEqual({ ok: true, value: { next: undefined } });
    }
  }
});

test("the caller or owner can cancel a long launcher wait without leaving a command for a later ask", async () => {
  const desk = makeSeat("desk", "local_d");
  const action = { kind: "setModel", model: "claude-opus-4-6" } as const;
  for (const end of ["cancel", "exit"]) {
    const world = createWorld([desk]);
    const caller = new AbortController();
    const pending = world.callControl({ seat: desk.seat, action }, caller.signal);
    world.clock.advance(PIPE_FIRST_TARGET_WAIT_MS + 1);
    if (end === "exit") {
      world.inputs.onSeatEnded(desk.seat, desk.token);
    } else {
      caller.abort();
    }
    expect(await pending, end).toMatchObject({
      kind: "refused",
      failure: { code: "BACKEND_DENIED", reason: expect.stringContaining("nothing was sent to it") },
    });
    // An ask that comes after is handed no command.
    const late = pollLauncher(world.inputs, desk, ["pipe-set-model"]);
    world.clock.advance(PIPE_HOLD_MS);
    expect(await late, end).toEqual({ ok: true, value: { next: undefined } });
  }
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

test("all control writes preserve legacy refusals until the caller opts into uncertain results", async () => {
  const desk = makeSeat("desk", "local_d");
  const world = createWorld([desk]);
  const writes = [
    [
      "pipe-set-model",
      { kind: "setModel", model: "claude-opus-4-6" },
      "pipeSetModel",
      "writing set_model to the program failed part way; the switch may still take effect",
    ],
    [
      "answer-question",
      { kind: "answerQuestion", deny: true },
      "answerQuestion",
      "the answer was still being written to the program when 7000 ms ran out; it may still land",
    ],
    [
      "pipe-set-effort",
      { kind: "setEffort", effort: "high" },
      "pipeSetEffort",
      "apply_flag_settings was still being written when 30000 ms ran out; it may still land",
    ],
  ] as const;
  for (const [capability, action, kind, reason] of writes) {
    for (const shouldReportUncertain of [false, true]) {
      const poll = pollLauncher(world.inputs, desk, [capability]);
      const pending = world.callControl({
        seat: desk.seat,
        action,
        ...(shouldReportUncertain && { shouldReportUncertain: true as const }),
      });
      const command = await expectCommand(poll);
      const label = `${capability} report=${shouldReportUncertain}`;
      expect(command.kind, label).toBe(kind);
      await reportOutcome(world.inputs, desk, { id: command.id, ok: false, reason, errorKind: "uncertain" });
      let expected: VerbReply = { kind: "refused", failure: { code: "BACKEND_DENIED", reason } };
      if (shouldReportUncertain) {
        expected = {
          kind: "reply",
          result: { seat: desk.seat, kind: action.kind, status: "uncertain", reason },
        };
      }
      expect(await pending, label).toEqual(expected);
    }
  }
});
