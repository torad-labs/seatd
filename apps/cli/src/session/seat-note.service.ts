import type { SeatdClient } from "@seatd/client/seatd-client";
import type { SeatLaunchSection } from "@seatd/protocol/seat-launch";
import { messageOf } from "@seatd/protocol/thrown-error";
import { readReadScreenResult } from "@seatd/protocol/verb-results-seat-input";
import type { TtyPort } from "../adapters/tty/tty.adapter.ts";
import { isClosedIoError } from "../cli/closed-io.policy.ts";
import {
  type NotePlacement,
  noteDrawing,
  noteErasure,
  noteLines,
  notePlacement,
} from "./seat-note.policy.ts";

type NoteState =
  /** Waiting for the seat to go quiet. */
  | { readonly kind: "waiting" }
  /** Asking the daemon for the seat's screen. */
  | { readonly kind: "asking" }
  | { readonly kind: "shown"; readonly lines: number; readonly placement: NotePlacement }
  /** Erased, given up, or never wanted: the note is not drawn again in this session. */
  | { readonly kind: "done" };

interface NoteOptions {
  readonly seat: string;
  readonly launch: SeatLaunchSection;
  readonly client: Pick<SeatdClient, "call">;
  readonly tty: Pick<TtyPort, "getDimensions" | "writeSegment" | "writeNotice">;
  /** Starts a timer and returns what cancels it. */
  startTimer(milliseconds: number, run: () => void): () => void;
  /** The wall clock the launch's age is read on. */
  now(): number;
  /** Whether the seat's last bytes closed every sequence they opened, so the note's land between them. */
  isBetweenSequences(): boolean;
  /** Whether the seat's bytes saved the cursor in the operator's terminal, whose one slot the note would overwrite. */
  hasSavedCursor(): boolean;
}

/** The note's terminal, where a write that throws because it closed is a terminal already gone. */
function writes(tty: Pick<TtyPort, "writeSegment">, segment: string): boolean {
  try {
    tty.writeSegment(segment);
  } catch (error: unknown) {
    if (isClosedIoError(error)) {
      return false;
    }
    throw error;
  }
  return true;
}

/**
 * How long a raw attach waits with nothing from the seat before it looks for room for the note: past the initial
 * paint, and long enough that a program drawing on its own has drawn.
 */
export const SEAT_NOTE_QUIET_MS = 600;

/**
 * The note a raw attach draws once, in the empty bottom of a seat that has gone quiet (`seat-note.policy.ts`), and
 * erases before the seat's next byte. Any output while it looks for room gives the note up for the session, so it
 * never lands on rows the program has drawn since the screen was read.
 */
export class SeatNote {
  private readonly options: NoteOptions;
  private state: NoteState = { kind: "waiting" };
  private cancelTimer: (() => void) | undefined;

  constructor(options: NoteOptions) {
    this.options = options;
  }

  /** Starts waiting for the seat to go quiet, from now when it was waiting already. */
  start(): void {
    this.cancelTimer?.();
    this.cancelTimer = this.options.startTimer(SEAT_NOTE_QUIET_MS, () => {
      this.cancelTimer = undefined;
      void this.look().catch((error: unknown): void => {
        this.state = { kind: "done" };
        this.options.tty.writeNotice(`attach: seat note failed: ${messageOf(error)}`);
      });
    });
  }

  /** Before the seat's next bytes reach the terminal: what erases the note, once it is shown, and nothing otherwise. */
  beforeOutput(): string {
    if (this.state.kind === "waiting") {
      this.start();
      return "";
    }
    return this.take();
  }

  /** The session ends or its window changes: the note is given up, and erased now if it is shown. */
  drop(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    const erasure = this.take();
    if (erasure.length > 0) {
      writes(this.options.tty, erasure);
    }
  }

  private take(): string {
    const { state } = this;
    this.state = { kind: "done" };
    if (state.kind !== "shown") {
      return "";
    }
    return noteErasure(state.lines, state.placement);
  }

  private isStillAsking(): boolean {
    return this.state.kind === "asking";
  }

  private async look(): Promise<void> {
    this.state = { kind: "asking" };
    const { client, seat, launch, tty } = this.options;
    const read = await client.call("readScreen", { args: { seat }, read: readReadScreenResult });
    const dimensions = await tty.getDimensions();
    if (!(this.isStillAsking() && read.ok && "frame" in read.value) || dimensions === undefined) {
      this.state = { kind: "done" };
      return;
    }
    const lines = noteLines(seat, { launch, now: this.options.now() });
    const placement = notePlacement({ frame: read.value.frame, terminal: dimensions, lines: lines.length });
    if (
      placement === undefined ||
      !this.options.isBetweenSequences() ||
      this.options.hasSavedCursor() ||
      !writes(tty, noteDrawing(lines, placement))
    ) {
      this.state = { kind: "done" };
      return;
    }
    this.state = { kind: "shown", lines: lines.length, placement };
  }
}

/**
 * The note a session draws, or none: a viewport's rows are painted by the daemon, not the client, and a seat the
 * daemon gave no launch for has nothing to say. `output` is the seat's byte stream as the session reads it: whether
 * its last bytes closed every sequence, and whether it saved the cursor.
 */
export function seatNoteFor(
  session: Pick<NoteOptions, "seat" | "client" | "tty"> & {
    readonly launch?: SeatLaunchSection | undefined;
    readonly isViewport: boolean;
    now?(): number;
  },
  edges: {
    startTimer: NoteOptions["startTimer"];
    output(): Pick<NoteOptions, "isBetweenSequences" | "hasSavedCursor">;
  },
): SeatNote | undefined {
  const { launch } = session;
  if (session.isViewport || launch === undefined) {
    return undefined;
  }
  return new SeatNote({
    seat: session.seat,
    launch,
    client: session.client,
    tty: session.tty,
    startTimer: edges.startTimer,
    now: session.now ?? Date.now,
    isBetweenSequences: () => edges.output().isBetweenSequences(),
    hasSavedCursor: () => edges.output().hasSavedCursor(),
  });
}
