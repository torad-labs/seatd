import { describeFailure } from "@seatd/client/client-failure";
import type { LocalViewport, SeatdClient, WriteRequest } from "@seatd/client/seatd-client";
import type { WriteEncoding } from "@seatd/protocol/capabilities";
import { type ViewportInput, ViewportMouseMapper } from "@seatd/protocol/viewport-input";
import { type AttachEnd, attachLost, connectionEnd, DETACHED, detailOf } from "./attach-end.policy.ts";
import { DETACH_PREFIX_WAIT_MS, DetachGate } from "./detach-gate.policy.ts";
import { chooseInputCodec, type InputCodec } from "./input-codec.policy.ts";

const MOUSE_REPORT_WAIT_MS = 35;

function writeRequestOf(seat: string, bytes: string, encoding: WriteEncoding | undefined): WriteRequest {
  if (encoding === undefined) {
    return { seat, bytes };
  }
  return { seat, bytes, encoding };
}

/**
 * What a write that came back leaves the session: nothing, the lost attach a refusal makes of it, or the
 * reconnect a daemon that went away makes of it.
 */
function endOfWrite(result: Awaited<ReturnType<SeatdClient["write"]>>): AttachEnd | undefined {
  if (result.ok) {
    return undefined;
  }
  return connectionEnd(result.error, `write failed: ${describeFailure(result.error)}`);
}

export interface KeyForwarderOptions {
  readonly isReadOnly?: boolean;
  readonly seat: string;
  readonly client: Pick<SeatdClient, "write">;
  readonly prefixChar: string;
  /** True when the daemon paints a crop of the seat's screen; false for `--raw`, the seat's own byte stream. */
  readonly isViewport: boolean;
  /** The `write` encodings the attach acknowledgement advertised. */
  readonly writeEncodings: readonly WriteEncoding[];
  /** How long the detach chord waits for the daemon to answer the keys typed before it. */
  readonly detachWriteWaitMs: number;
  /** The session's one clock edge. Returns what cancels the timer. */
  startTimer(milliseconds: number, run: () => void): () => void;
  /** True once the session has ended, after which keys are dropped. */
  isEnded(): boolean;
  /** Ends the session: as lost when a write fails, as a detach when the chord is typed. */
  finish(end: AttachEnd): void;
  readonly onCopyMode: ((isActive: boolean) => void) | undefined;
}

/**
 * Carries the operator's keys to the seat: through the detach gate, which holds the prefix a moment and
 * ends the session on the chord, and as the bytes the terminal sent. Every write is tracked until the
 * daemon answers it, so a detach can wait for the keys typed before it.
 */
export class KeyForwarder {
  private readonly options: KeyForwarderOptions;
  private readonly gate: DetachGate;
  private readonly codec: InputCodec;
  /** Each write still waiting for its reply, settling to the end it causes when it fails. */
  private readonly inFlight: Set<Promise<AttachEnd | undefined>>;
  private cancelPrefixWait: (() => void) | undefined;
  private cancelDetachWait: (() => void) | undefined;
  private cancelMouseWait: (() => void) | undefined;
  private readonly mouse = new ViewportMouseMapper();
  private viewportGeneration = 0;
  private hasDetachChord = false;

  constructor(options: KeyForwarderOptions) {
    this.options = options;
    let onCopyMode: ((isActive: boolean) => void) | undefined;
    if (!options.isViewport && options.prefixChar !== "\u001b") {
      ({ onCopyMode } = options);
    }
    this.gate = new DetachGate(options.prefixChar, onCopyMode);
    this.codec = chooseInputCodec(options.writeEncodings);
    this.inFlight = new Set();
  }

  /** One read from the keyboard: what is not the chord goes to the seat, and a bare prefix waits for its key. */
  accept(bytes: Uint8Array): void {
    if (this.options.isEnded()) {
      return;
    }
    this.forwardKeys(this.readKeys(bytes));
  }

  /** Delayed mapper literals take the same detach gate as bytes released by a keyboard read. */
  private forwardKeys(segment: string): void {
    const outcome = this.gate.accept(segment);
    if (outcome.forwarded.length > 0) {
      this.sendWrite(outcome.forwarded);
    }
    this.waitOnHeldPrefix();
    if (outcome.shouldDetach) {
      this.detachOnceWritesAnswer();
    }
  }

  /** True once the operator typed the detach chord: whatever ends the session after it, they asked to leave. */
  get isDetaching(): boolean {
    return this.hasDetachChord;
  }

  whenWritesAnswer(): Promise<void> {
    return Promise.all([...this.inFlight]).then(() => undefined);
  }

  /** The session is ending. A bare prefix held as half a detach chord is a keystroke the seat is owed. */
  release(): void {
    this.stopPrefixWait();
    this.cancelDetachWait?.();
    this.cancelMouseWait?.();
    if (this.options.isViewport) {
      this.sendWrite(this.gate.accept(this.codec.read(this.mouse.flush())).forwarded);
    }
    // `attach/Attach.kt:212-220`.
    const heldPrefix = this.gate.flushPending();
    if (heldPrefix.length > 0) {
      this.sendWrite(heldPrefix);
    }
    this.gate.close();
  }

  /**
   * A viewport's mouse reports move from the crop's cells to the seat's. On the seat's own byte stream the
   * terminal reports the mouse as the program asked, at the seat's cells, so its reports go as typed.
   */
  private readKeys(bytes: Uint8Array): string {
    if (this.options.isViewport) {
      this.cancelMouseWait?.();
      const mapped = this.mouse.accept(bytes);
      if (this.mouse.hasPending) {
        this.cancelMouseWait = this.options.startTimer(MOUSE_REPORT_WAIT_MS, () => {
          this.cancelMouseWait = undefined;
          if (!(this.options.isEnded() || this.mouse.hasPendingMouseReport)) {
            this.forwardKeys(this.codec.read(this.mouse.flush()));
          }
        });
      }
      return this.codec.read(mapped);
    }
    return this.codec.read(bytes);
  }

  invalidateViewport(): number {
    this.viewportGeneration += 1;
    this.mouse.invalidateGeometry();
    return this.viewportGeneration;
  }

  viewportInput(input: ViewportInput, geometry: LocalViewport | undefined): void {
    this.mouse.completePaint(input, geometry);
    if (geometry?.generation === this.viewportGeneration) {
      this.mouse.restoreGeometry();
    }
  }

  beginPaint(): void {
    this.mouse.beginPaint();
  }

  private sendWrite(forwarded: string): void {
    if (this.options.isReadOnly === true || forwarded.length === 0) {
      return;
    }
    const request = writeRequestOf(this.options.seat, this.codec.carry(forwarded), this.codec.encoding);
    const outcome = this.options.client
      .write(request)
      .then(endOfWrite, (error: unknown) => attachLost(`write failed: ${detailOf(error)}`));
    this.inFlight.add(outcome);
    void outcome.then(
      (failure) => {
        this.inFlight.delete(outcome);
        if (failure !== undefined) {
          this.options.finish(failure);
        }
      },
      (error: unknown) => {
        this.inFlight.delete(outcome);
        this.options.finish(attachLost(`write failed: ${detailOf(error)}`));
      },
    );
  }

  private stopPrefixWait(): void {
    this.cancelPrefixWait?.();
    this.cancelPrefixWait = undefined;
  }

  /**
   * A bare prefix waits `DETACH_PREFIX_WAIT_MS` for the detach key, then is typed into the seat, so a
   * prefix meant for the program inside is never held (`attach/Attach.kt:183-209`). Every read starts
   * the wait over, as the legacy's did.
   */
  private waitOnHeldPrefix(): void {
    this.stopPrefixWait();
    if (!this.gate.hasPendingPrefix) {
      return;
    }
    this.cancelPrefixWait = this.options.startTimer(DETACH_PREFIX_WAIT_MS, () => {
      this.cancelPrefixWait = undefined;
      if (this.options.isEnded()) {
        return;
      }
      const heldPrefix = this.gate.flushPending();
      if (heldPrefix.length > 0) {
        this.sendWrite(heldPrefix);
      }
    });
  }

  /**
   * The keys typed before the chord are delivered first, and one the daemon refused makes this a lost
   * attach. The wait for their answers is bounded by `detachWriteWaitMs`, after which the session detaches.
   */
  private detachOnceWritesAnswer(): void {
    this.hasDetachChord = true;
    const answered = Promise.all([...this.inFlight]);
    const waited = new Promise<void>((resolve) => {
      this.cancelDetachWait = this.options.startTimer(this.options.detachWriteWaitMs, resolve);
    });
    void Promise.race([answered, waited]).then(
      () => {
        this.options.finish(DETACHED);
      },
      (error: unknown) => {
        this.options.finish(attachLost(`detach wait failed: ${detailOf(error)}`));
      },
    );
  }
}
