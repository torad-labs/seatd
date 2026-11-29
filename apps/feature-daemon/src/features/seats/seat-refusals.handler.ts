import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { RawInitialGrid } from "@seatd/protocol/spawn-options";
import { launchRefusalOf } from "@seatd/protocol/wire-refusals";
import { type GridSize, parseGridSize } from "#kernel/grid-size.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { newSeatNameRefusalReason, type SeatName } from "#kernel/seat-name.ts";
import type { SpawnFailure } from "./seat.service.ts";
import { pipeInputRefusal } from "./seat-pipe-process.service.ts";

/*
 * The wire failures the seat verbs answer with, in the port's own text: what a refused spawn, workDir, write,
 * signal or initial grid says to its caller.
 */

function spawnFailureOf(failure: SpawnFailure): WireFailure {
  // The port's rules for a new name (19-contracts.md section 5): the legacy took a name of any length,
  // a lone surrogate included.
  if (failure.kind === "nameRefused") {
    return { code: "SPAWN_FAILED", reason: newSeatNameRefusalReason(failure.refusal) };
  }
  return launchRefusalOf(failure);
}

/** A `workDir` that is neither `.` nor absolute. The port's text. */
function workDirFailure(): WireFailure {
  return { code: "MALFORMED", reason: "workDir must be an absolute path" };
}

/** Typing into a pipe seat, whose input belongs to the program that started it (32-pipe-seats.md). */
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
  pipeSeatFailure,
  spawnFailureOf,
  unknownSignalFailure,
  workDirFailure,
  writeEncodingFailure,
};
