import { describeFailure } from "@seatd/client/client-failure";
import type { CallOptions, SeatdClient } from "@seatd/client/seatd-client";
import { type ResizeResult, readResizeResult } from "@seatd/protocol/verb-results-seat-input";
import type { TerminalDimensions, TtyPort } from "../adapters/tty/tty.adapter.ts";
import { isClosedIoError } from "../cli/closed-io.policy.ts";
import { detailOf } from "./attach-end.policy.ts";
import { fitToTier, fittedNotice, type GridTier } from "./seat-size.policy.ts";

export interface WindowSizerOptions {
  readonly seat: string;
  readonly client: Pick<SeatdClient, "resize" | "call">;
  readonly isReadOnly?: boolean;
  /** A raw window already fitted before opening its stream. */
  readonly initialSize?: TerminalDimensions | undefined;
  readonly tty: TtyPort;
  /** True when the daemon paints a crop of the seat's screen; false for `--raw`, the seat's own byte stream. */
  readonly isViewport: boolean;
  /** What the daemon checks each resize against: the crop's bounds, or under `--raw` the seat's grid's. */
  readonly tier: GridTier;
  /** True once the session has ended, after which nothing is sent and nothing is said. */
  isEnded(): boolean;
  /** Invalidates local mouse geometry synchronously, before reading dimensions or starting a round trip. */
  invalidateViewport(): number;
  onNotice?(): void;
}

/** Keeps the seat's size to the operator's window, and says so when the window cannot be followed. */
export class WindowSizer {
  private readonly options: WindowSizerOptions;
  private hasReportedFit: boolean;
  private isLastResizeRefused: boolean;
  private followGeneration = 0;
  private initialSize: TerminalDimensions | undefined;
  private readonly running = new Set<Promise<void>>();
  private isCopyPaused: boolean;
  private shouldFollow: boolean;
  private shouldRepaint: boolean;

  constructor(options: WindowSizerOptions) {
    this.options = options;
    this.initialSize = options.initialSize;
    this.hasReportedFit = false;
    this.isLastResizeRefused = false;
    this.isCopyPaused = false;
    this.shouldFollow = false;
    this.shouldRepaint = false;
  }

  /** Drain existing replies before socket reads stop; later resize events coalesce into one follow. */
  pauseForCopy(): Promise<void> {
    this.isCopyPaused = true;
    return Promise.all([...this.running]).then(() => undefined);
  }

  resumeAfterCopy(): void {
    this.isCopyPaused = false;
    const { shouldRepaint, shouldFollow } = this;
    this.shouldRepaint = false;
    this.shouldFollow = false;
    if (shouldRepaint) {
      void this.repaintByResizeWiggle().catch((error: unknown): void => this.reportResizeFailure(error));
    } else if (shouldFollow) {
      void this.followWindow().catch((error: unknown): void => this.reportResizeFailure(error));
    }
  }

  private reportResizeFailure(error: unknown): void {
    if (this.options.isEnded()) {
      return;
    }
    try {
      this.notice(`attach: window resize failed: ${detailOf(error)}`);
    } catch (noticeError: unknown) {
      if (!isClosedIoError(noticeError)) {
        reportError(noticeError);
      }
    }
  }

  private track(operation: Promise<void>): Promise<void> {
    const tracked = operation.then(
      (): void => {
        this.running.delete(tracked);
      },
      (error: unknown): void => {
        this.running.delete(tracked);
        this.reportResizeFailure(error);
      },
    );
    this.running.add(tracked);
    return tracked;
  }

  followWindow(): Promise<void> {
    if (this.isCopyPaused) {
      this.shouldFollow = true;
      return Promise.resolve();
    }
    return this.track(this.followCurrentWindow());
  }

  private async followCurrentWindow(): Promise<void> {
    const initial = this.initialSize;
    this.initialSize = undefined;
    this.followGeneration += 1;
    const following = this.followGeneration;
    let generation: number | undefined;
    if (this.options.isViewport) {
      generation = this.options.invalidateViewport();
    }
    const size = await this.currentDimensions();
    if (size !== undefined && following === this.followGeneration && !this.options.isEnded()) {
      await this.resizeSeat(size, generation, initial);
    }
  }

  /**
   * `--raw`'s repair for output the daemon dropped: one row less, then the size again. The seat gets a
   * SIGWINCH pair and repaints itself whole (`attach/Cli.kt:747-760`). A viewport attach never does this,
   * because there the daemon queues the repaint itself and a resize would reach every viewer. The window
   * is read again before the size goes back, because it may have been resized during the first round
   * trip, and the resize that followed it must not be undone by a size read before it.
   */
  repaintByResizeWiggle(): Promise<void> {
    if (this.isCopyPaused) {
      this.shouldRepaint = true;
      return Promise.resolve();
    }
    return this.track(this.repaintNow());
  }

  private async repaintNow(): Promise<void> {
    const window = await this.currentDimensions();
    if (window === undefined || this.options.isEnded()) {
      return;
    }
    const size = fitToTier(window, this.options.tier);
    if (size.rows < 2) {
      return;
    }
    await this.sendResize({ cols: size.cols, rows: size.rows - 1 });
    const now = await this.currentDimensions();
    if (!this.options.isEnded()) {
      await this.resizeSeat(now ?? window);
    }
  }

  private notice(text: string): void {
    this.options.tty.writeNotice(text);
    this.options.onNotice?.();
  }

  private async currentDimensions(): Promise<TerminalDimensions | undefined> {
    try {
      return await this.options.tty.getDimensions();
    } catch (error: unknown) {
      if (!this.options.isEnded()) {
        this.notice(`attach: could not read terminal size: ${detailOf(error)}`);
      }
      return undefined;
    }
  }

  /**
   * Sends one resize. A refusal is not fatal: the seat keeps its size and the attach goes on, and the
   * operator is told once per run of refusals, so a window dragged across many sizes says it once. A
   * failure of the connection itself is the pump's to report.
   */
  private async sendResize(size: TerminalDimensions, generation?: number): Promise<void> {
    const { seat, client, isViewport } = this.options;
    let resized: Awaited<ReturnType<SeatdClient["resize"]>>;
    try {
      let request: Parameters<SeatdClient["resize"]>[0] = {
        seat,
        cols: size.cols,
        rows: size.rows,
        isViewport,
      };
      if (generation !== undefined) {
        request = { ...request, localViewportGeneration: generation };
      }
      if (this.options.isReadOnly === true) {
        let watching: CallOptions<ResizeResult> = {
          args: { seat, cols: size.cols, rows: size.rows },
          read: readResizeResult,
        };
        if (generation !== undefined) {
          watching = { ...watching, localViewportGeneration: generation };
        }
        resized = await client.call("watchResize", watching);
      } else {
        resized = await client.resize(request);
      }
    } catch (error: unknown) {
      if (!this.options.isEnded()) {
        this.notice(`attach: resize request failed: ${detailOf(error)}`);
      }
      return;
    }
    if (resized.ok) {
      this.isLastResizeRefused = false;
      return;
    }
    if (resized.error.kind !== "refused") {
      return;
    }
    if (!(this.isLastResizeRefused || this.options.isEnded())) {
      this.notice(
        `attach: the daemon refused to resize the seat to ${size.cols}x${size.rows}: ${describeFailure(resized.error)}`,
      );
    }
    this.isLastResizeRefused = true;
  }

  /**
   * Sizes the seat to the window, brought inside the tier the daemon checks it against, so a window past
   * the tier still moves the crop as far as it may go instead of being refused and freezing it
   * (`attach/Cli.kt:424-455`). The first time the window does not fit, the operator is told.
   */
  private async resizeSeat(
    window: TerminalDimensions,
    generation?: number,
    initial?: TerminalDimensions,
  ): Promise<void> {
    const { tier } = this.options;
    const fitted = fitToTier(window, tier);
    if (fitted !== window && !this.hasReportedFit && !this.options.isEnded()) {
      this.hasReportedFit = true;
      this.notice(fittedNotice({ window, fitted, tier }));
    }
    if (initial?.cols === fitted.cols && initial.rows === fitted.rows) {
      return;
    }
    await this.sendResize(fitted, generation);
  }
}
