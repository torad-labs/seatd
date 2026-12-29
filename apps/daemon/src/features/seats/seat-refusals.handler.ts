import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { RawInitialGrid } from "@seatd/protocol/spawn-options";
import { launchRefusalOf } from "@seatd/protocol/wire-refusals";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { type GridSize, parseGridSize } from "#kernel/grid-size.ts";
import type { InputRefusal } from "#kernel/input-refusal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { newSeatNameRefusalReason, type SeatName } from "#kernel/seat-name.ts";
import type { SpawnFailure } from "./seat.service.ts";
import { pipeInputRefusal } from "./seat-pipe-process.service.ts";

/*
 * The wire failures the seat verbs answer with, in the port's own text: what a refused spawn, path, write,
 * signal or initial grid says to its caller.
 */

function spawnFailureOf(failure: SpawnFailure): WireFailure {
  if (failure.kind === "nameRefused") {
    return { code: "SPAWN_FAILED", reason: newSeatNameRefusalReason(failure.refusal) };
  }
  return launchRefusalOf(failure);
}

/** A `workDir` that is neither `.` nor absolute. The port's text. */
function workDirFailure(): WireFailure {
  return { code: "MALFORMED", reason: "workDir must be an absolute path" };
}

/** A path a verb may leave out, which must be absolute when it is sent. */
function optionalAbsolute(path: string | undefined): Result<AbsolutePath | undefined, WireFailure> {
  if (path === undefined) {
    return ok(undefined);
  }
  const parsed = parseAbsolutePath(path);
  if (!parsed.ok) {
    return err({ code: "MALFORMED", reason: "A terminal path must be absolute." });
  }
  return parsed;
}

/** Typing into a pipe seat, whose input belongs to the program that started it (docs/architecture.md). */
function pipeSeatFailure(seat: SeatName): WireFailure {
  return { code: "BACKEND_DENIED", reason: pipeInputRefusal(seat) };
}

/** A `sig` outside the eleven the `signal` verb may send. The port's text. */
function unknownSignalFailure(sig: string): WireFailure {
  return { code: "MALFORMED", reason: `unknown signal: ${sig}` };
}

/** Base64 `write` bytes that do not decode. The port's text. */
function writeEncodingFailure(): WireFailure {
  return { code: "MALFORMED", reason: "write bytes are not valid base64" };
}

/**
 * A write the seat's terminal did not take. The seat is live and, but for `holderLost`, none of the bytes were sent,
 * so the caller may send them again once the reason has passed: it is a refusal, never an acknowledgement. After
 * `holderLost` some may have arrived, and the caller reads the seat before sending anything again.
 */
function inputRefusedFailure(seat: SeatName, reason: InputRefusal): WireFailure {
  switch (reason) {
    case "holderUnreachable":
      return {
        code: "BACKEND_DENIED",
        reason: `input to ${seat} was not sent: the terminal holder is unreachable`,
      };
    case "holderBacklogged":
      return {
        code: "BACKEND_DENIED",
        reason: `input to ${seat} was not sent: the terminal holder is not reading its queue`,
      };
    case "holderDetached":
      return {
        code: "BACKEND_DENIED",
        reason: `input to ${seat} was not sent: the connection to the terminal holder is ending`,
      };
    case "holderLost":
      return {
        code: "BACKEND_DENIED",
        reason: `input to ${seat} may or may not have been sent: the connection to the terminal holder failed while sending it`,
      };
    case "terminalClosed":
      return { code: "BACKEND_DENIED", reason: `input to ${seat} was not sent: its terminal is closed` };
    case "tooLarge":
      return { code: "MALFORMED", reason: `input to ${seat} was not sent: it is more than one frame holds` };
    default: {
      const unreachable: never = reason;
      throw new Error(`unreachable input refusal ${String(unreachable)}`);
    }
  }
}

/**
 * The grid a spawn or respawn asks its PTY and screen to be born at, checked by the one grid validator before
 * anything is admitted. Undefined when neither cols nor rows was sent; one without the other is refused.
 */
function initialGridOf(raw: RawInitialGrid | undefined): Result<GridSize | undefined, WireFailure> {
  if (raw === undefined) {
    return ok(undefined);
  }
  if (raw.cols === undefined || raw.rows === undefined) {
    return err({ code: "MALFORMED", reason: "An initial grid needs both cols and rows." });
  }
  const grid = parseGridSize(raw);
  if (!grid.ok) {
    let subject = "the cell count";
    if ("axis" in grid.error) {
      subject = grid.error.axis;
    }
    return err({
      code: "MALFORMED",
      reason: `The initial grid is refused: ${subject} is ${grid.error.kind}.`,
    });
  }
  return ok(grid.value);
}

export {
  initialGridOf,
  inputRefusedFailure,
  optionalAbsolute,
  pipeSeatFailure,
  spawnFailureOf,
  unknownSignalFailure,
  workDirFailure,
  writeEncodingFailure,
};
