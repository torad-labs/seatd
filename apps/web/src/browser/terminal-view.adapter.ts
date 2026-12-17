import {
  type ViewportInput,
  ViewportMouseMapper,
  type ViewportPaintPhase,
} from "@seatd/protocol/viewport-input";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { fitBrowserViewport } from "./browser-grid.policy.ts";
import { BrowserMouseGeometry } from "./browser-mouse-geometry.policy.ts";

const CELL_WIDTH_ESTIMATE = 8.5;
const VIEWPORT_PADDING = 24;
const MAX_PENDING_CHARACTERS = 1_048_576;
const CONTROL_START = 64;
const CONTROL_END = 127;
const CONTROL_MODULUS = 32;
const MAX_MOUSE_REPORT_CHARACTERS = 64;
const FOCUS_IN = "\u001b[I";
const FOCUS_OUT = "\u001b[O";
const encoder = new TextEncoder();

export interface TerminalViewOptions {
  readonly element: HTMLElement;
  readonly isControl: boolean;
  onInput(bytes: string, options?: { readonly isBinary: boolean }): void;
  onResize(size: { cols: number; rows: number }): void;
  onOverflow(): void;
  onCtrlChange?(): void;
}

/** Watch viewers can pan horizontally up to the supported viewport width, without resizing the seat. */
export class TerminalView {
  readonly #terminal: Terminal;
  readonly #fit = new FitAddon();
  readonly #observer: ResizeObserver;
  readonly #options: TerminalViewOptions;
  #mouse = new ViewportMouseMapper();
  #pendingBytes = 0;
  #isCtrl = false;
  #isReady = false;
  #isVisible = true;
  #firstPaint = Promise.withResolvers<void>();
  #canonicalCols = 80;
  readonly #geometry = new BrowserMouseGeometry();
  readonly #paintGenerations: number[] = [];

  constructor(options: TerminalViewOptions) {
    this.#options = options;
    this.#terminal = new Terminal({
      fontFamily: '"IBM Plex Mono", "SFMono-Regular", Consolas, monospace',
      fontSize: 14,
      theme: {
        background: "#191e19",
        foreground: "#e3e5d8",
        cursor: "#c5d9b9",
        selectionBackground: "#4a6449",
      },
      scrollback: 10_000,
      disableStdin: true,
      cursorBlink: false,
      screenReaderMode: true,
      allowProposedApi: false,
      convertEol: false,
    });
    this.#terminal.loadAddon(this.#fit);
    this.#terminal.open(options.element);
    this.#terminal.onData((bytes) => this.input(bytes));
    this.#terminal.onBinary((bytes) => this.input(bytes, { isBinary: true }));
    this.#observer = new ResizeObserver(() => this.resize());
    this.#observer.observe(options.element.parentElement ?? options.element);
  }

  resize(): void {
    if (!this.#isVisible) {
      return;
    }
    this.#options.element.style.minWidth = "0";
    let size = this.#fit.proposeDimensions();
    if (!this.#options.isControl && size !== undefined && size.cols < this.#canonicalCols) {
      this.#options.element.style.minWidth = `${Math.ceil(this.#canonicalCols * CELL_WIDTH_ESTIMATE + VIEWPORT_PADDING)}px`;
      size = this.#fit.proposeDimensions();
    }
    // Bound the actual xterm allocation too; clipping only the wire grid leaves blank, unreachable cells.
    const fitted = fitBrowserViewport(size ?? this.size());
    if (fitted.cols !== this.#terminal.cols || fitted.rows !== this.#terminal.rows) {
      // Reflow moves visible cells before the debounced server resize. Old mouse coordinates stop here.
      this.#geometry.invalidate();
    }
    this.#terminal.resize(fitted.cols, fitted.rows);
    this.#options.onResize({ cols: this.#terminal.cols, rows: this.#terminal.rows });
  }

  size(): { cols: number; rows: number } {
    return { cols: this.#terminal.cols, rows: this.#terminal.rows };
  }

  canonicalWidth(cols: number): void {
    this.#canonicalCols = fitBrowserViewport({ cols, rows: 1 }).cols;
    this.resize();
  }

  /** A resize reply is a wire-order fence; paints started before it retain their older generation. */
  prepareViewportReply(): () => void {
    return this.#geometry.prepareReply();
  }

  painted(): Promise<void> {
    return this.#firstPaint.promise;
  }

  beginStream(): void {
    this.setReady(false);
    this.invalidateGeometry();
    this.#mouse = new ViewportMouseMapper();
    this.#paintGenerations.length = 0;
    this.#firstPaint.resolve();
    this.#firstPaint = Promise.withResolvers<void>();
  }

  invalidateGeometry(): void {
    this.#geometry.invalidate();
    this.#mouse.flush();
  }

  setVisible(isVisible: boolean): void {
    if (this.#isVisible !== isVisible) {
      this.invalidateGeometry();
      this.#isVisible = isVisible;
      this.setReady(this.#isReady);
      if (isVisible) {
        this.resize();
      }
    }
  }

  write(
    chunk: string,
    paint?: { readonly viewportInput?: ViewportInput; readonly viewportPaint?: ViewportPaintPhase },
  ): void {
    const mouse = this.#mouse;
    const firstPaint = this.#firstPaint;
    // Only a chunk xterm accepts is charged: a refused one never gets a completion callback to refund it.
    if (this.#pendingBytes + chunk.length > MAX_PENDING_CHARACTERS) {
      this.#options.onOverflow();
      return;
    }
    this.#pendingBytes += chunk.length;
    if (paint?.viewportPaint === "start" || paint?.viewportPaint === "complete") {
      this.#mouse.beginPaint();
      this.#paintGenerations.push(this.#geometry.paintGeneration);
    }
    let generation: number | undefined;
    if (paint?.viewportInput !== undefined) {
      generation = this.#paintGenerations.shift() ?? this.#geometry.paintGeneration;
    }
    this.#terminal.write(chunk, () => {
      this.#pendingBytes -= chunk.length;
      if (paint?.viewportInput !== undefined) {
        mouse.completePaint(paint.viewportInput);
        if (generation !== undefined) {
          this.#geometry.completePaint(generation);
        }
        firstPaint.resolve();
      }
    });
  }

  inputArrow(direction: "up" | "down"): void {
    let prefix = "\u001b[";
    let suffix = "A";
    if (this.#terminal.modes.applicationCursorKeysMode) {
      prefix = "\u001bO";
    }
    if (direction === "down") {
      suffix = "B";
    }
    this.input(`${prefix}${suffix}`);
  }

  input(bytes: string, options?: { readonly isBinary: boolean }): void {
    if (!(this.#options.isControl && this.#isReady && this.#isVisible)) {
      return;
    }
    if (bytes === FOCUS_IN || bytes === FOCUS_OUT) {
      this.#options.onInput(bytes, options);
      return;
    }
    const first = bytes.charCodeAt(0);
    let input = bytes;
    if (
      options?.isBinary !== true &&
      this.#isCtrl &&
      bytes.length === 1 &&
      first >= CONTROL_START &&
      first <= CONTROL_END
    ) {
      input = String.fromCharCode(first % CONTROL_MODULUS);
    }
    if (
      input.length <= MAX_MOUSE_REPORT_CHARACTERS &&
      (input.startsWith("\u001b[M") || input.startsWith("\u001b[<")) &&
      this.#terminal.modes.mouseTrackingMode !== "none"
    ) {
      this.forwardMouse(input, options?.isBinary === true);
      return;
    }
    this.#options.onInput(input, options);
    if (this.#isCtrl) {
      this.#isCtrl = false;
      this.#options.onCtrlChange?.();
    }
  }

  private forwardMouse(input: string, isBinary: boolean): void {
    if (!this.#geometry.canForward) {
      return;
    }
    let encoded = encoder.encode(input);
    if (isBinary) {
      encoded = Uint8Array.from(input, (character) => character.charCodeAt(0));
    }
    let source: { readonly sourceMouseEncoding: "legacy" } | undefined;
    if (isBinary) {
      source = { sourceMouseEncoding: "legacy" };
    }
    const mapped = this.#mouse.accept(encoded, source);
    const tail = this.#mouse.flush();
    const binary =
      Array.from(mapped, (byte) => String.fromCharCode(byte)).join("") +
      Array.from(tail, (byte) => String.fromCharCode(byte)).join("");
    this.#options.onInput(binary, { isBinary: true });
  }

  setReady(isReady: boolean): void {
    this.#isReady = isReady;
    this.#terminal.options.disableStdin = !(isReady && this.#options.isControl && this.#isVisible);
  }

  toggleCtrl(): boolean {
    this.#isCtrl = !this.#isCtrl;
    this.#options.onCtrlChange?.();
    return this.#isCtrl;
  }
  get isCtrl(): boolean {
    return this.#isCtrl;
  }
  focus(): void {
    this.#terminal.focus();
  }
  dispose(): void {
    this.#firstPaint.resolve();
    this.#observer.disconnect();
    this.#terminal.dispose();
  }
}
