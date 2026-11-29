import { createDaemonServerMemory } from "#features/daemon/daemon-server.memory.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { buildHarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import type { TurnEntry, TurnEntryAnswer } from "#features/messaging/turn-entry.port.ts";
import type { SubmitLimits } from "#features/submit/submit.types.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createSeatInputGate, type SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { harnessOfSeat } from "./fleet-bridges.ts";
import { type ClaudeBox, createClaudeBox } from "./server-world/_claude-box-program.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./server-world/feature-ports.memory.ts";
import { createTurnEntryBridge } from "./turn-entry-bridge.ts";

/* The terminal TurnEntry over a real seat service and screen, with a Claude-like program in the seat's terminal. */

const START_MS = 1_795_125_845_000;
const MAX_SEATS = 8;
const WAIT_MS = 2000;
const POLL_MS = 5;
const MAX_ATTEMPTS = 3;
const LIMITS: SubmitLimits = { maxAttempts: MAX_ATTEMPTS, waitMs: WAIT_MS, pollMs: POLL_MS };

interface BridgeWorld {
  readonly features: MemoryFeatures;
  readonly seat: SeatName;
  readonly program: ClaudeBox;
  readonly entry: TurnEntry;
  readonly seatInput: SeatInputGate;
  /** Runs a call of the bridge to its end, turning the clock as its waits need. */
  drive<Result>(pending: Promise<Result>): Promise<Result>;
}

/** A daemon booted over memory edges, one claude seat spawned, and a Claude-like program drawing in its terminal. */
async function bridgeWorld(
  options: { readonly hasInputBox?: boolean; readonly sessionName?: string } = {},
): Promise<BridgeWorld> {
  const features = createMemoryFeatures({
    clock: createManualClock({ startMs: START_MS }),
    maxSeats: MAX_SEATS,
  });
  await features.runDaemon(createDaemonServerMemory());
  const { spawned } = await features.spawnSeat("builder-a");
  const process = features.launcher.processes.find((started) => started.pid === spawned.pid);
  if (process === undefined) {
    throw new Error(`bridge world: no process ${spawned.pid}`);
  }
  const size = features.screens.sizeOf(spawned.seat);
  if (size === undefined) {
    throw new Error("bridge world: the seat has no screen");
  }
  const program = createClaudeBox({
    columns: size.cols,
    rows: size.rows,
    sessionName: options.sessionName,
    emit: (chunk: Uint8Array): void => process.emit(chunk),
  });
  features.launcher.runProgram(spawned.pid, (bytes: Uint8Array): void => program.input(bytes));
  const catalog = buildHarnessCatalog([]);
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  const harnessOf = (seat: SeatName): HarnessProfile | undefined => {
    const profile = harnessOfSeat(seat, { seats: features.seats, harnesses: catalog.value });
    if (profile !== undefined && options.hasInputBox === false) {
      return { ...profile, inputBox: undefined };
    }
    return profile;
  };
  const seatInput = createSeatInputGate();
  const entry = createTurnEntryBridge({
    seats: features.seats,
    screens: features.screens,
    harnessOf,
    seatInput,
    clock: features.clock,
    limits: LIMITS,
  });
  return {
    features,
    seat: spawned.seat,
    program,
    entry,
    seatInput,
    drive: <Result>(pending: Promise<Result>): Promise<Result> => features.drive(pending),
  };
}

/** Enters `text` with hooks that do nothing, resuming at `resumeAt` pieces. */
function enterText(world: BridgeWorld, text: string, resumeAt = 0): Promise<TurnEntryAnswer> {
  return world.drive(
    world.entry.enter(world.seat, {
      text,
      resumeAt,
      onTyping: (): void => undefined,
      onEnter: (): void => undefined,
      signal: new AbortController().signal,
    }),
  );
}

/** The pieces a held answer says the box holds, which the caller hands back to resume or erase them. */
function typedPiecesOf(answer: TurnEntryAnswer): number {
  if (answer.kind === "held") {
    return answer.typedPieces ?? 0;
  }
  return 0;
}

export type { BridgeWorld };
export { bridgeWorld, enterText, typedPiecesOf };
