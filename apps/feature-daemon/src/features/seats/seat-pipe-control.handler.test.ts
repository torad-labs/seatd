import { expect, test } from "bun:test";
import type { PipeControlCapability, PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import type { PipeControlArguments } from "@seatd/protocol/verb-pipe-control";
import { type PipeControlResult, readPipeControlResult } from "@seatd/protocol/verb-pipe-control-results";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import type { Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { pipeControlVerbs } from "./seat-pipe-control.handler.ts";
import { createPipeInputs, type PipeInputs } from "./seat-pipe-input.service.ts";
import type { PipeControlCommandOut, PipeTakeResult } from "./seat-pipe-input.types.ts";
import type { SeatSummary } from "./seat-service-deps.port.ts";

const START_MS = 1_700_000_000_000;
const FAKE_PID = 1000;

interface FakeSeat {
  readonly seat: SeatName;
  readonly token: string;
  readonly isPipe: boolean;
  readonly hostSession: string | undefined;
  hasExited: boolean;
}

function makeSeat(raw: string, hostSession?: string, isPipe = true): FakeSeat {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad test seat name ${raw}`);
  }
  return { seat: parsed.value, token: `tok-${raw}`, isPipe, hostSession, hasExited: false };
}

function summaryOf(entry: FakeSeat): SeatSummary {
  return {
    seat: entry.seat,
    name: entry.seat,
    pid: FAKE_PID,
    scope: undefined,
    episodeLabel: undefined,
    hasExited: entry.hasExited,
    exit: undefined,
    workDir: undefined,
    group: undefined,
    work: undefined,
    isPipe: entry.isPipe,
    hostSession: entry.hostSession,
    run: 1,
    launch: undefined,
    id: undefined,
  };
}

interface TestWorld {
  readonly inputs: PipeInputs;
  readonly bySeat: Map<SeatName, FakeSeat>;
  callControl(args: PipeControlArguments): Promise<VerbReply>;
}

function unusedPipe(): never {
  throw new Error("unused");
}

function createWorld(entries: readonly FakeSeat[]): TestWorld {
  const bySeat = new Map(entries.map((entry) => [entry.seat, entry]));
  const inputs: PipeInputs = createPipeInputs({
    clock: createManualClock(START_MS),
    runningOf: (seat: SeatName) => {
      const entry = bySeat.get(seat);
      if (entry === undefined || entry.hasExited) {
        return;
      }
      return { token: entry.token, startedAt: START_MS };
    },
  });
  const verbs = pipeControlVerbs({
    seats: {
      list: () => [...bySeat.values()].map(summaryOf),
      isAlive: (seat: SeatName): boolean => bySeat.get(seat)?.hasExited === false,
      pipes: { launch: unusedPipe, adopt: unusedPipe, report: unusedPipe, inputs },
    },
  });
  return {
    inputs,
    bySeat,
    callControl: (args: PipeControlArguments): Promise<VerbReply> =>
      verbs.pipeControl.run({
        principal: { kind: "host" },
        args,
        connectionLost: new AbortController().signal,
      }),
  };
}

function pollLauncher(
  inputs: PipeInputs,
  seat: FakeSeat,
  capabilities: readonly PipeControlCapability[],
): Promise<Result<PipeTakeResult, string>> {
  return inputs.takeInput(seat.seat, { token: seat.token, written: undefined, capabilities });
}

async function expectCommand(poll: Promise<Result<PipeTakeResult, string>>): Promise<PipeControlCommandOut> {
  const delivered = await poll;
  if (!delivered.ok || delivered.value.control === undefined) {
    throw new Error("expected control command on launcher");
  }
  return delivered.value.control;
}

function reportOutcome(
  inputs: PipeInputs,
  seat: FakeSeat,
  controlResult: PipeControlOutcome,
): Promise<Result<PipeTakeResult, string>> {
  return inputs.takeInput(seat.seat, {
    token: seat.token,
    written: undefined,
    controlResult,
    isControlReport: true,
  });
}

function decodedValueOf(reply: VerbReply): PipeControlResult {
  if (reply.kind !== "reply") {
    throw new Error(`expected reply, got ${reply.kind}`);
  }
  const decoded = readPipeControlResult(reply.result);
  if (!decoded.ok) {
    throw new Error(`bad pipeControl result: ${decoded.error.reason}`);
  }
  return decoded.value;
}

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
