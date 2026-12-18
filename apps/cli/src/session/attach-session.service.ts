import type { ClientFailure } from "@seatd/client/client-failure";
import type { LocalViewport, SeatdClient } from "@seatd/client/seatd-client";
import type { WriteEncoding } from "@seatd/protocol/capabilities";
import type { SeatLaunchSection } from "@seatd/protocol/seat-launch";
import type { ViewportInput } from "@seatd/protocol/viewport-input";
import type { TerminalDimensions, TtyPort } from "../adapters/tty/tty.adapter.ts";
import { isClosedIoError } from "../cli/closed-io.policy.ts";
import { type AttachEnd, attachLost, DETACHED, detailOf } from "./attach-end.policy.ts";
import { KeyForwarder } from "./attach-keys.service.ts";
import { OutputPump } from "./attach-output.service.ts";
import { WindowSizer } from "./attach-window.service.ts";
import { MOUSE_MODES_OFF } from "./seat-mouse-modes.policy.ts";
import { type SeatNote, seatNoteFor } from "./seat-note.service.ts";
import { CANONICAL_TIER, type GridTier, VIEWPORT_TIER } from "./seat-size.policy.ts";
import { TERMINAL_RESTORE } from "./terminal-restore.policy.ts";

/** What the daemon checks each resize against: the crop's bounds, or under `--raw` the seat's grid's. */
function tierOf(isViewport: boolean): GridTier {
  if (isViewport) {
    return VIEWPORT_TIER;
  }
  return CANONICAL_TIER;
}

/**
 * One attach, from its listeners going on to its terminal being back. Every way out comes through
 * `finish`, which puts the terminal back and removes every listener the session added, so nothing here
 * throws past it.
 */
class AttachRun {
  private readonly options: AttachSessionOptions;
  private readonly keys: KeyForwarder;
  private readonly window: WindowSizer;
  private readonly output: OutputPump;
  private readonly note: SeatNote | undefined;
  private readonly disposers: Array<() => void>;
  private readonly ended: Promise<AttachEnd>;
  private readonly settle: (reason: AttachEnd) => void;
  private end: AttachEnd | undefined;
  private restored: Promise<void>;
  private pump: Promise<void>;
  private copyGeneration = 0;

  constructor(options: AttachSessionOptions) {
    const { seat, client, tty, isViewport } = options;
    this.options = options;
    this.disposers = [];
    this.restored = Promise.resolve();
    this.pump = Promise.resolve();
    const ending = Promise.withResolvers<AttachEnd>();
    this.ended = ending.promise;
    this.settle = ending.resolve;
    const startTimer = options.startTimer ?? startRealTimer;
    this.note = seatNoteFor(options, { startTimer, output: () => this.output });
    this.keys = new KeyForwarder({
      seat,
      client,
      prefixChar: options.prefixChar,
      isViewport,
      isReadOnly: options.isReadOnly === true,
      writeEncodings: options.writeEncodings,
      detachWriteWaitMs: DETACH_WRITE_WAIT_MS,
      startTimer,
      onCopyMode: (isActive: boolean): void => this.setCopyMode(isActive),
      isEnded: (): boolean => this.end !== undefined,
      finish: (reason: AttachEnd): void => {
        this.finish(reason);
      },
    });
    this.window = new WindowSizer({
      seat,
      client,
      tty,
      isViewport,
      isReadOnly: options.isReadOnly === true,
      initialSize: options.initialSize,
      tier: tierOf(isViewport),
      isEnded: (): boolean => this.end !== undefined,
      invalidateViewport: (): number => this.keys.invalidateViewport(),
      onNotice: (): void => this.onWindowNotice(),
    });
    this.output = new OutputPump({
      seat,
      client,
      tty,
      isViewport,
      isSafeRender: options.isSafeRender,
      window: this.window,
      ended: this.ended,
      onViewportInput: (input: ViewportInput, geometry: LocalViewport | undefined): void =>
        this.keys.viewportInput(input, geometry),
      onViewportPaintStart: (): void => this.keys.beginPaint(),
      onCopyMode: (isActive: boolean): void => this.writeCopyMode(isActive),
      isEnded: (): boolean => this.end !== undefined,
      finish: (reason: AttachEnd): void => {
        this.finish(reason);
      },
      note: this.note,
    });
  }

  async run(): Promise<AttachEnd> {
    this.start();
    const reason = await this.ended;
    try {
      this.options.client.close();
    } catch (error: unknown) {
      if (!isClosedIoError(error)) {
        this.options.tty.writeNotice(`attach: failed to close daemon connection: ${detailOf(error)}`);
      }
    }
    await this.pump;
    await this.restored;
    return reason;
  }

  private start(): void {
    const { tty, isViewport } = this.options;
    try {
      const onResizeError = (error: unknown): void => this.reportResizeError(error);
      // A signal that stops the process ends the session as a detach; listening starts before raw mode.
      this.disposers.push(
        tty.onDetachSignal(() => this.finish(DETACHED)),
        tty.onResize(() => {
          this.note?.drop();
          void this.window.followWindow().catch(onResizeError);
        }),
        tty.onInput((bytes) => this.keys.accept(bytes)),
      );
      tty.enterRawMode();
      if (!isViewport) {
        // Ahead of the seat's first byte: the seat's own modes, drawn next, decide what the mouse does.
        this.output.startMouse();
      }
      this.pump = this.output.run();
      this.note?.start();
      // Not awaited: while the terminal is behind, the daemon's reply waits behind the output the session
      // stopped reading, and the session must still reach its ending, where closing the client answers it.
      void this.window.followWindow().catch(onResizeError);
    } catch (error) {
      this.finish(attachLost(detailOf(error)));
    }
  }

  private reportResizeError(error: unknown): void {
    if (this.end === undefined) {
      this.options.tty.writeNotice(`attach: window resize failed: ${detailOf(error)}`);
    }
  }

  private onWindowNotice(): void {
    if (!this.options.isViewport) {
      this.output.onLocalNotice();
    }
  }

  /** Copy mode gives the mouse to the terminal's own selection, and leaving it gives it back to the seat. */
  private writeCopyMode(isActive: boolean): void {
    if (isActive) {
      this.options.tty.writeSegment(MOUSE_MODES_OFF);
    } else {
      this.options.tty.writeSegment(this.output.seatMouseModes());
    }
  }

  private setCopyMode(isActive: boolean): void {
    this.copyGeneration += 1;
    if (isActive) {
      void this.beginCopy({ generation: this.copyGeneration, resized: this.window.pauseForCopy() }).catch(
        (error: unknown): void => {
          this.finish(attachLost(`copy mode failed: ${detailOf(error)}`));
        },
      );
    } else {
      try {
        this.output.setPaused(false);
        this.window.resumeAfterCopy();
      } catch (error) {
        this.finish(attachLost(`terminal write failed: ${detailOf(error)}`));
      }
    }
  }

  private async beginCopy(input: {
    readonly generation: number;
    readonly resized: Promise<void>;
  }): Promise<void> {
    try {
      // The keys before the chord in this very read are forwarded after the gate returns.
      await Promise.resolve();
      await Promise.all([this.keys.whenWritesAnswer(), input.resized]);
      if (input.generation === this.copyGeneration && this.end === undefined) {
        this.output.setPaused(true);
      }
    } catch (error) {
      this.finish(attachLost(`terminal write failed: ${detailOf(error)}`));
    }
  }

  private finish(ending: AttachEnd): void {
    if (this.end !== undefined) {
      return;
    }
    let reason = ending;
    // The daemon going away under a typed detach chord does not turn the detach into a reconnect.
    if (reason.cause === "disconnected" && this.keys.isDetaching) {
      reason = DETACHED;
    }
    this.end = reason;
    this.note?.drop();
    this.keys.release();
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch (error: unknown) {
        if (!isClosedIoError(error)) {
          this.options.tty.writeNotice(`attach: listener cleanup failed: ${detailOf(error)}`);
        }
      }
    }
    // A daemon that went away leaves the attach going on: it reconnects, and raw mode stays on so the keys
    // typed meanwhile are read and dropped rather than echoed, and the detach chord still reads as one.
    // The seat's modes are put back all the same, so the terminal sends nothing for the seat meanwhile.
    if (reason.cause !== "disconnected") {
      try {
        this.options.tty.exitRawMode();
      } catch (error: unknown) {
        if (!isClosedIoError(error)) {
          this.options.tty.writeNotice(`attach: failed to exit raw mode: ${detailOf(error)}`);
        }
      }
    }
    // Nothing of the seat's is drawn after this: the output pump stops at the ending, so this is the last
    // write but the lines `--safe` held back, said on the terminal once it is back.
    this.restored = restoreTerminal(this.options.tty).then(() => this.output.sayBlocked());
    this.settle(reason);
  }
}

/** Starts a timer and returns what cancels it. */
export type StartTimer = (milliseconds: number, run: () => void) => () => void;

/**
 * What the session needs of its connection to the daemon; the client `createSeatdClient` returns is one.
 * Reads pause while the operator's terminal is behind, so what the seat prints meanwhile waits in the
 * daemon, where its limits apply, and not in this process (`attach/Cli.kt:641-643`). `failure` names why
 * the connection ended, for the lost line.
 */
export type AttachConnection = Pick<SeatdClient, "write" | "resize" | "call" | "events" | "close"> & {
  /** Why the connection ended, once it has. */
  readonly failure: ClientFailure | undefined;
  pauseReads(): void;
  resumeReads(): void;
};

export interface AttachSessionOptions {
  readonly isReadOnly?: boolean;
  readonly initialSize?: TerminalDimensions | undefined;
  readonly seat: string;
  readonly client: AttachConnection;
  /** The operator's terminal. The lines the session prints for the operator go through it too. */
  readonly tty: TtyPort;
  readonly prefixChar: string;
  /** True when the daemon paints a crop of the seat's screen; false for `--raw`, the seat's own byte stream. */
  readonly isViewport: boolean;
  /** The `write` encodings the attach acknowledgement advertised. */
  readonly writeEncodings: readonly WriteEncoding[];
  /** `--safe`: every byte bound for the operator's terminal passes the sanitizer first. */
  readonly isSafeRender: boolean;
  /** The session's one clock edge, for the detach prefix's wait and the detach's own. Left out, it is `setTimeout`. */
  readonly startTimer?: StartTimer;
  /** What the seat runs, which a raw attach notes on a quiet seat's empty bottom (`seat-note.policy.ts`). */
  readonly launch?: SeatLaunchSection | undefined;
  /** The wall clock the note's age is read on. Left out, it is `Date.now`. */
  now?(): number;
}

/**
 * How long the detach chord waits for the daemon to answer the keys typed before it. A refusal in that
 * time still makes the detach a lost attach. The daemon answers a write at once, so only a daemon that
 * holds the connection open and stops answering takes longer, and it would otherwise hold the detach for
 * as long as it held the connection.
 */
export const DETACH_WRITE_WAIT_MS = 1000;

/**
 * Puts the operator's terminal back after the last byte drawn on it, and resolves once it is, so the
 * teardown line printed next lands on a terminal that is already back. Written by the client itself, so
 * `--safe` never sees it (`terminal-restore.policy.ts`).
 */
export async function restoreTerminal(tty: TtyPort): Promise<void> {
  try {
    await tty.writeLast(TERMINAL_RESTORE);
  } catch (error: unknown) {
    if (!isClosedIoError(error)) {
      throw error;
    }
  }
}

/**
 * Runs one attach until it ends, and says how it ended. Every way out comes through `finish`, which puts
 * the terminal back and removes every listener the session added, so nothing here throws past it. A
 * `disconnected` end alone leaves raw mode on, for the caller that reconnects, and that caller leaves it.
 */
export function runAttachSession(options: AttachSessionOptions): Promise<AttachEnd> {
  return new AttachRun(options).run();
}

/** The real clock: starts a timer and returns what cancels it. */
export function startRealTimer(milliseconds: number, run: () => void): () => void {
  const timer = setTimeout(run, milliseconds);
  return (): void => {
    clearTimeout(timer);
  };
}
