import type { ClientEvent, LocalViewport, SeatdClient } from "@seatd/client/seatd-client";
import { messageOf } from "@seatd/protocol/thrown-error";
import type { ViewportInput } from "@seatd/protocol/viewport-input";
import type { TtyPort } from "../adapters/tty/tty.adapter.ts";
import {
  type AttachEnd,
  attachLost,
  connectionClosed,
  SEAT_EXITED,
  STREAM_ENDED_BY_DAEMON,
} from "./attach-end.policy.ts";
import type { WindowSizer } from "./attach-window.service.ts";
import { SafeRenderParser } from "./safe-render.policy.ts";
import { SeatMouseModes } from "./seat-mouse-modes.policy.ts";
import type { SeatNote } from "./seat-note.service.ts";
import { TerminalBoundary } from "./terminal-boundary.policy.ts";

const REPAINT_NOTICE = "attach: output to this terminal was dropped, so the seat is asked to repaint";

/** What the pump does after one event: read on, wait for a terminal that is behind, or stop. */
type EventStep = "go-on" | "wait-for-terminal" | "stop";

export interface OutputPumpOptions {
  readonly seat: string;
  readonly client: Pick<SeatdClient, "events" | "failure" | "pauseReads" | "resumeReads">;
  readonly tty: TtyPort;
  /** True when the daemon paints a crop of the seat's screen; false for `--raw`, the seat's own byte stream. */
  readonly isViewport: boolean;
  /** `--safe`: every byte bound for the operator's terminal passes the sanitizer first. */
  readonly isSafeRender: boolean;
  /** Repaints a `--raw` seat once the daemon says it dropped output. */
  readonly window: Pick<WindowSizer, "repaintByResizeWiggle">;
  /** Settles when the session ends. */
  readonly ended: Promise<AttachEnd>;
  /** True once the session has ended, after which no event is read. */
  isEnded(): boolean;
  /** Ends the session: as lost when the stream or the terminal fails, as the seat's exit when it exits. */
  finish(end: AttachEnd): void;
  onViewportInput(input: ViewportInput, geometry: LocalViewport | undefined): void;
  onViewportPaintStart(): void;
  onCopyMode(isActive: boolean): void;
  /** A raw attach's note on a quiet seat, erased before the seat's next bytes (`seat-note.service.ts`). */
  readonly note?: Pick<SeatNote, "beforeOutput"> | undefined;
}

/** Carries what the seat prints to the operator's terminal, and holds the daemon back when it falls behind. */
export class OutputPump {
  private readonly options: OutputPumpOptions;
  private readonly renderer: SafeRenderParser;
  /**
   * Blocked sequences, said once the attach ends and the terminal is back: a line drawn while attached would
   * scroll the seat's screen under a program that does not repaint, and its mouse would then land on other cells.
   */
  private readonly blockedNotices: string[];
  private hasReportedRepaint: boolean;
  private paused: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  private isWaitingForTerminal = false;
  private shouldPause: boolean;
  private readonly boundary = new TerminalBoundary();
  private readonly mouseModes = new SeatMouseModes();
  private pendingViewport:
    | { readonly input: ViewportInput; readonly geometry: LocalViewport | undefined }
    | undefined;
  /**
   * Only marked daemon-generated paints opt into canonical input-mode setters. Older viewport streams
   * without paint metadata retain the visual allowlist; raw seat output always retains it.
   */
  private activePaint: { readonly geometry: LocalViewport | undefined } | undefined;

  constructor(options: OutputPumpOptions) {
    this.options = options;
    this.shouldPause = false;
    this.blockedNotices = [];
    this.hasReportedRepaint = false;
    this.renderer = new SafeRenderParser({
      isSafe: options.isSafeRender,
      onBlocked: (family: string, length: number): void => {
        this.blockedNotices.push(`attach: blocked terminal ${family} sequence (${length} bytes)`);
      },
    });
  }

  /** A local copy holds this viewer only; the seat continues and normal bounded backpressure applies. */
  setPaused(isPaused: boolean): void {
    this.shouldPause = isPaused;
    if (isPaused) {
      this.pauseAtBoundary();
    } else if (this.paused !== undefined) {
      this.paused.resolve();
      this.paused = undefined;
      this.options.onCopyMode(false);
      if (!(this.options.isEnded() || this.isWaitingForTerminal)) {
        this.options.client.resumeReads();
      }
    }
  }

  /**
   * What the terminal is sent before anything of the seat's: alternate scroll off, since the terminal's own
   * default may turn wheel steps into arrows the program never asked for (`seat-mouse-modes.policy.ts`).
   */
  startMouse(): void {
    this.options.tty.writeSegment(this.mouseModes.takeCorrection());
  }

  /** The seat's mouse tracking and encoding as setters, for handing the mouse back after local copy mode. */
  seatMouseModes(): string {
    return this.mouseModes.restore();
  }

  /**
   * Reads the seat's mouse modes from what was drawn, and corrects the terminal's alternate scroll after a reset,
   * once the seat has closed every sequence it opened.
   */
  private followSeatMouse(visible: string): boolean {
    this.mouseModes.accept(visible);
    if (!this.boundary.isComplete) {
      return true;
    }
    const correction = this.mouseModes.takeCorrection();
    if (correction.length === 0) {
      return true;
    }
    return this.options.tty.writeSegment(correction);
  }

  /** Says the sequences `--safe` blocked, each family once, and resolves once they reached the terminal. */
  sayBlocked(): Promise<void> {
    const { tty } = this.options;
    for (const notice of this.blockedNotices.splice(0)) {
      tty.writeNotice(notice);
    }
    return tty.drained();
  }

  /** Whether the seat's last bytes closed every sequence they opened, so the client's own land between them. */
  isBetweenSequences(): boolean {
    return this.boundary.isComplete;
  }

  /** Whether the seat's bytes saved the cursor in the operator's terminal, which a note must then leave alone. */
  hasSavedCursor(): boolean {
    return this.boundary.hasSavedCursor;
  }

  /** Notices cancel the real terminal unit, including when stderr itself is redirected. */
  onLocalNotice(): void {
    this.options.tty.writeSegment("\u0018");
    this.boundary.reset();
    this.pauseAtBoundary();
  }

  private pauseAtBoundary(): void {
    if (this.shouldPause && this.paused === undefined && this.boundary.isComplete) {
      this.paused = Promise.withResolvers<void>();
      this.options.client.pauseReads();
      this.options.onCopyMode(true);
    }
  }

  /** Reads the daemon's events until the session ends or the stream does. Never rejects. */
  async run(): Promise<void> {
    const { client, finish, isEnded } = this.options;
    try {
      for await (const event of client.events()) {
        if (this.paused !== undefined) {
          await this.waitForResume();
        }
        if (isEnded()) {
          return;
        }
        const step = this.onEvent(event);
        if (step === "stop") {
          return;
        }
        if (step === "wait-for-terminal") {
          await this.waitForTerminal();
          if (isEnded()) {
            return;
          }
          this.completeViewportInput();
        }
      }
      finish(connectionClosed(client.failure));
    } catch (error) {
      finish(attachLost(messageOf(error)));
    }
  }

  private completeViewportInput(): void {
    if (this.pendingViewport !== undefined) {
      this.options.onViewportInput(this.pendingViewport.input, this.pendingViewport.geometry);
      this.pendingViewport = undefined;
    }
  }

  private async waitForResume(): Promise<void> {
    if (this.paused !== undefined && !this.options.isEnded()) {
      await Promise.race([this.paused.promise, this.options.ended]);
      return this.waitForResume();
    }
  }

  private onEvent(event: ClientEvent): EventStep {
    if (event.seat !== this.options.seat) {
      return "go-on";
    }
    if (event.kind === "output") {
      return this.onOutputEvent(event);
    }
    if (event.kind === "exit") {
      return this.onExit(event.exitCode);
    }
    if (event.kind === "diverged") {
      this.onDiverged();
    }
    return "go-on";
  }

  private onOutputEvent(event: Extract<ClientEvent, { readonly kind: "output" }>): EventStep {
    if (event.viewportPaint === "start" || event.viewportPaint === "complete") {
      if (this.options.isViewport) {
        this.renderer.reset();
        this.activePaint = { geometry: event.localViewport };
      }
      this.options.onViewportPaintStart();
    }
    let geometry = event.localViewport;
    if (this.activePaint !== undefined) {
      ({ geometry } = this.activePaint);
    }
    let step: EventStep = "go-on";
    if (event.chunk !== undefined && event.chunk.length > 0 && !this.show(event.chunk)) {
      step = "wait-for-terminal";
    }
    if (this.options.isViewport && (event.viewportPaint === "end" || event.viewportPaint === "complete")) {
      // An unfinished generated sequence must not borrow its final byte from ordinary output.
      this.renderer.reset();
      this.activePaint = undefined;
    }
    if (event.viewportInput !== undefined) {
      // The high-water boolean only bounds the queue. A crop becomes usable after output completion,
      // even when a small paint was accepted below that threshold.
      this.pendingViewport = { input: event.viewportInput, geometry };
      return "wait-for-terminal";
    }
    return step;
  }

  /**
   * A seat's own exit always carries its exit code on an attach stream. An exit without one is the daemon
   * ending this stream while the seat runs on, as it does when it cannot paint the viewport, so it is a
   * lost attach and never reads as the seat having exited.
   */
  private onExit(exitCode: number | undefined): EventStep {
    if (exitCode === undefined) {
      this.options.finish(attachLost(STREAM_ENDED_BY_DAEMON));
    } else {
      this.options.finish(SEAT_EXITED);
    }
    return "stop";
  }

  private onDiverged(): void {
    // What arrives next starts fresh, so a sequence torn by the gap must not swallow it.
    this.renderer.reset();
    this.activePaint = undefined;
    if (this.options.isViewport) {
      return;
    }
    if (!this.hasReportedRepaint) {
      this.hasReportedRepaint = true;
      this.options.tty.writeNotice(REPAINT_NOTICE);
    }
    this.onLocalNotice();
    void this.options.window.repaintByResizeWiggle().catch((error: unknown): void => {
      if (!this.options.isEnded()) {
        this.options.tty.writeNotice(`attach: repaint resize failed: ${messageOf(error)}`);
      }
    });
  }

  /** Draws one chunk of the seat's output, and says whether the terminal is keeping up. */
  private show(chunk: string): boolean {
    const { tty } = this.options;
    const visible = this.renderer.render(chunk, { isViewportPaint: this.activePaint !== undefined });
    let isKeepingUp = true;
    if (visible.length > 0) {
      const erasure = this.options.note?.beforeOutput() ?? "";
      try {
        isKeepingUp = tty.writeSegment(`${erasure}${visible}`);
        this.boundary.accept(visible);
        if (!this.options.isViewport) {
          isKeepingUp = this.followSeatMouse(visible) && isKeepingUp;
        }
      } catch (error) {
        this.options.finish(attachLost(`terminal write failed: ${messageOf(error)}`));
        return true;
      }
    }
    this.pauseAtBoundary();
    return isKeepingUp;
  }

  /**
   * Stops reading the daemon until the terminal has caught up, or the session ends. What the seat prints
   * meanwhile waits in the daemon's queue for this attach, and past that queue's limit the daemon drops it
   * and says so with `diverged` (docs/agent-integration.md, Limits).
   */
  private async waitForTerminal(): Promise<void> {
    const { client, tty, ended, isEnded } = this.options;
    this.isWaitingForTerminal = true;
    client.pauseReads();
    await Promise.race([tty.drained(), ended]);
    this.isWaitingForTerminal = false;
    if (!isEnded() && this.paused === undefined) {
      client.resumeReads();
    }
  }
}
