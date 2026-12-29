import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { PipeControlCapability, PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import type { PipeControlArguments } from "@seatd/protocol/verb-pipe-control";
import { type PipeControlResult, readPipeControlResult } from "@seatd/protocol/verb-pipe-control-results";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { Result } from "#kernel/result.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { pipeControlVerbs } from "./seat-pipe-control.handler.ts";
import { createPipeInputs, type PipeInputs } from "./seat-pipe-input.service.ts";
import type { PipeControlCommandOut, PipeTakeResult } from "./seat-pipe-input.types.ts";
import type { SeatSummary } from "./seat-service-deps.port.ts";

/*
 * A daemon's seats and their launchers for `pipeControl`'s handler tests: real pipe inputs over a manual clock,
 * with each launcher's poll and report made by the test.
 */

/** The first episode `seatd.db` numbers, as its `seat_<episode>` id spells it. */
function firstSession(): EpisodeId {
  const parsed = parseSeatId("seat_1");
  if (parsed === undefined) {
    throw new Error("seat_1 is not a seat id");
  }
  return parsed;
}

const START_MS = 1_700_000_000_000;
const FAKE_PID = 1000;
/** The session every running fake seat's process runs. */
const SESSION: EpisodeId = firstSession();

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
  readonly clock: ManualClock;
  readonly bySeat: Map<SeatName, FakeSeat>;
  callControl(args: PipeControlArguments, connectionLost?: AbortSignal): Promise<VerbReply>;
}

function unusedPipe(): never {
  throw new Error("unused");
}

function createWorld(entries: readonly FakeSeat[]): TestWorld {
  const bySeat = new Map(entries.map((entry) => [entry.seat, entry]));
  const clock = createManualClock(START_MS);
  const inputs: PipeInputs = createPipeInputs({
    generation: "control",
    quiesced: new AbortController().signal,
    clock,
    runningOf: (seat: SeatName) => {
      const entry = bySeat.get(seat);
      if (entry === undefined || entry.hasExited) {
        return;
      }
      return { token: entry.token, session: SESSION };
    },
  });
  const verbs = pipeControlVerbs({
    seats: {
      list: () => [...bySeat.values()].map(summaryOf),
      isAlive: (seat: SeatName): boolean => bySeat.get(seat)?.hasExited === false,
      pipes: {
        switchesOf: unusedPipe,
        launch: unusedPipe,
        adopt: unusedPipe,
        holds: unusedPipe,
        again: unusedPipe,
        report: unusedPipe,
        inputs,
      },
    },
  });
  return {
    inputs,
    clock,
    bySeat,
    callControl: (
      args: PipeControlArguments,
      connectionLost: AbortSignal = new AbortController().signal,
    ): Promise<VerbReply> => verbs.pipeControl.run({ principal: { kind: "host" }, args, connectionLost }),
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

export { createWorld, decodedValueOf, expectCommand, makeSeat, pollLauncher, reportOutcome };
