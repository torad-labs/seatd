import { refusalEffect } from "#kernel/input-refusal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore, SeatRuntime } from "./seat-core.service.ts";
import type { SeatWriteFailure, WriteOptions, WriteOutcome } from "./seat-input.types.ts";
import type { WriteOrigin } from "./seat-launcher.port.ts";
import { countInputRefused } from "./seat-pressure.service.ts";
import { seatGone } from "./seat-state-view.policy.ts";

/*
 * Bytes written to a live seat: typed in its input turn, typed at once, or the screen's replies to its program. What
 * the terminal answers is passed on, so a caller is told the bytes were taken or that none were sent, and why.
 */

/** Bytes for one seat. */
interface SeatBytes {
  readonly seat: SeatName;
  readonly bytes: Uint8Array;
}

/** The runtime of a seat that is live, which holds the process keys can reach. */
function liveRuntime(core: SeatCore, seat: SeatName): SeatRuntime | undefined {
  const record = core.deps.registry.get(seat);
  if (record?.state.kind !== "live") {
    return undefined;
  }
  return core.runtimes.get(seat);
}

/** What a generation's terminal answered a write with, and who wrote it: only caller input's refusals are counted. */
interface Answered {
  readonly runtime: SeatRuntime;
  readonly origin: WriteOrigin;
  readonly outcome: WriteOutcome | undefined;
}

/** Preserve the reason, including uncertainty when the holder connection failed during handoff. */
function takenOrRefused(seat: SeatName, answered: Answered): Result<void, SeatWriteFailure> {
  const { outcome } = answered;
  if (outcome === undefined) {
    return seatGone(seat);
  }
  if (outcome.ok) {
    return ok();
  }
  if (answered.origin === "caller") {
    countInputRefused(answered.runtime, outcome.error);
  }
  return err({ kind: "inputRefused", seat, reason: outcome.error });
}

/** Writes through the seat's live process, or answers that the seat is gone. */
function writeLive(core: SeatCore, target: SeatBytes, origin: WriteOrigin): Result<void, SeatWriteFailure> {
  const runtime = liveRuntime(core, target.seat);
  if (runtime?.process === undefined) {
    return seatGone(target.seat);
  }
  return takenOrRefused(target.seat, {
    runtime,
    origin,
    outcome: runtime.process.write(target.bytes, origin),
  });
}

/**
 * Types keys whose turn has come, into the seat generation they were written for. A seat that ended while they
 * waited, or was replaced by a new process under its name, gets nothing; the keys are counted, never logged.
 * Says whether the terminal took them; undefined when the seat was gone and nothing was tried.
 */
function typeIfStillLive(core: SeatCore, target: SeatBytes, runtime: SeatRuntime): WriteOutcome | undefined {
  if (liveRuntime(core, target.seat) !== runtime || runtime.process === undefined) {
    core.deps.logger.info("keys queued behind a submit were dropped: the seat ended first", {
      seat: target.seat,
      bytes: target.bytes.byteLength,
    });
    return undefined;
  }
  return runtime.process.write(target.bytes, "caller");
}

/**
 * A failed handoff may have delivered some bytes; do not replay or claim they never arrived. The caller was told the
 * keys were taken, so the refusal is counted against the generation as well as logged: status is where it shows.
 */
function logQueuedRefusal(
  core: SeatCore,
  target: SeatBytes,
  queued: { readonly runtime: SeatRuntime; readonly outcome: WriteOutcome | undefined },
): void {
  const { outcome } = queued;
  if (outcome?.ok === false) {
    countInputRefused(queued.runtime, outcome.error);
    let message = "keys queued behind a submit were refused by the terminal and not sent";
    if (refusalEffect(outcome.error, false) === "uncertain") {
      message = "delivery of keys queued behind a submit is uncertain; not retrying";
    }
    core.deps.logger.warn(message, {
      seat: target.seat,
      bytes: target.bytes.byteLength,
      reason: outcome.error,
    });
  }
}

/**
 * Keys to a live seat, typed in the seat's input turn. A terminal known to refuse them now (its holder is away or not
 * reading) refuses them before anything is queued. An immediate write returns the terminal's result.
 * Behind a turn, success means admission to the seat's input line. Any later failure is logged, not retried.
 */
function writeToSeat(
  core: SeatCore,
  target: SeatBytes,
  options?: WriteOptions,
): Result<void, SeatWriteFailure> {
  const { seat } = target;
  const runtime = liveRuntime(core, seat);
  if (runtime?.process === undefined) {
    return seatGone(seat);
  }
  const known = runtime.process.inputRefusal?.(target.bytes.byteLength);
  if (known !== undefined) {
    countInputRefused(runtime, known);
    return err({ kind: "inputRefused", seat, reason: known });
  }
  options?.beforeTyping?.();
  let typed: WriteOutcome | undefined;
  const landed = core.deps.seatInput.typeInTurn(seat, () => {
    typed = typeIfStillLive(core, target, runtime);
  });
  if (landed.kind === "typed") {
    return takenOrRefused(seat, { runtime, origin: "caller", outcome: typed });
  }
  landed.typed
    .then(() => logQueuedRefusal(core, target, { runtime, outcome: typed }))
    .catch((error: unknown) => {
      core.deps.logger.warn("keys queued behind a submit failed to reach the seat", {
        seat,
        error: String(error),
      });
    });
  return ok();
}

/** Bytes to a live seat at once, outside the input turn. */
function writeNowToSeat(core: SeatCore, target: SeatBytes): Result<void, SeatWriteFailure> {
  return writeLive(core, target, "caller");
}

/** The screen's answers to the program's own queries: terminal replies, never input. */
function replyToSeat(core: SeatCore, target: SeatBytes): Result<void, SeatWriteFailure> {
  if ((liveRuntime(core, target.seat)?.rawTerminals?.size ?? 0) > 0) {
    return ok();
  }
  return writeLive(core, target, "terminalReply");
}

/** The seat service's writes over `core`: keys in the seat's input turn, keys at once, and the screen's replies. */
function seatWrites(core: SeatCore): {
  write(seat: SeatName, bytes: Uint8Array, options?: WriteOptions): Result<void, SeatWriteFailure>;
  writeNow(seat: SeatName, bytes: Uint8Array): Result<void, SeatWriteFailure>;
  reply(seat: SeatName, bytes: Uint8Array): Result<void, SeatWriteFailure>;
} {
  return {
    write: (seat: SeatName, bytes: Uint8Array, options?: WriteOptions) =>
      writeToSeat(core, { seat, bytes }, options),
    writeNow: (seat: SeatName, bytes: Uint8Array) => writeNowToSeat(core, { seat, bytes }),
    reply: (seat: SeatName, bytes: Uint8Array) => replyToSeat(core, { seat, bytes }),
  };
}

export { liveRuntime, seatWrites };
