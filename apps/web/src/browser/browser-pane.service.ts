import type { SeatEventMessage } from "@seatd/protocol/messages.types";
import type { WebSession } from "../control/web-access.types.ts";
import { type BrowserInput, createBrowserInput } from "./browser-input.service.ts";
import { failureText } from "./browser-labels.policy.ts";
import {
  applyBrowserViewportSize,
  attachBrowserViewport,
  resizeBrowserViewport,
} from "./browser-viewport.service.ts";
import { BrowserWire } from "./browser-wire.adapter.ts";
import { TerminalView } from "./terminal-view.adapter.ts";

const RESIZE_DELAY_MS = 150;

interface PaneOptions {
  readonly id: string;
  readonly seat: string;
  readonly element: HTMLElement;
  readonly session: WebSession;
  readonly shouldResizeCanonical: boolean;
  onState(pane: BrowserPane): void;
  onNotice(reason: string): void;
}

/** Each stream, queued input, viewport acknowledgement and paint retains its own immutable seat. */
export class BrowserPane {
  readonly id: string;
  readonly seat: string;
  readonly element: HTMLElement;
  readonly terminal: TerminalView;
  readonly #options: PaneOptions;
  #stream: BrowserWire | undefined;
  #input: BrowserInput | undefined;
  #resize: ReturnType<typeof setTimeout> | undefined;
  readonly #lifetime = { isDisposed: false };
  #isVisible = true;
  #isAttached = false;
  #state = "Connecting…";

  constructor(options: PaneOptions) {
    this.#options = options;
    this.id = options.id;
    this.seat = options.seat;
    this.element = options.element;
    this.terminal = new TerminalView({
      element: options.element,
      isControl: options.session.mode === "control",
      onInput: (bytes: string, inputOptions?: { readonly isBinary: boolean }): void => {
        const input = this.#input;
        if (input === undefined) {
          return;
        }
        void input.write(bytes, inputOptions).catch((error: unknown): void => {
          if (!this.#lifetime.isDisposed) {
            this.#options.onNotice(`${this.seat}: ${failureText(error)}`);
          }
        });
      },
      onResize: (): void => this.#scheduleResize(),
      onOverflow: (): void => this.#stream?.close(),
      onCtrlChange: (): void => this.#options.onState(this),
    });
  }

  get state(): string {
    return this.#state;
  }
  get isAttached(): boolean {
    return this.#isAttached;
  }

  #setState(state: string, isAttached: boolean): void {
    this.#state = state;
    this.#isAttached = isAttached;
    this.terminal.setReady(isAttached);
    this.#options.onState(this);
  }

  async connect(): Promise<void> {
    if (this.#lifetime.isDisposed) {
      return;
    }
    const previous = this.#stream;
    this.#stream = undefined;
    previous?.close();
    this.terminal.beginStream();
    this.#setState("Connecting…", false);
    const stream = new BrowserWire({
      credential: this.#options.session.credential,
      onEvent: (event: SeatEventMessage): void => {
        if (this.#stream === stream && !this.#lifetime.isDisposed) {
          this.#event(event);
        }
      },
      onClose: (reason: string): void => {
        if (this.#stream === stream && !this.#lifetime.isDisposed) {
          this.#stream = undefined;
          this.#setState("Disconnected", false);
          this.#options.onNotice(`${this.seat}: ${reason}`);
        }
      },
    });
    this.#stream = stream;
    this.#input = createBrowserInput(stream, {
      seat: this.seat,
      isCurrent: (): boolean => this.#stream === stream && this.#isAttached && !this.#lifetime.isDisposed,
      onError: (error: unknown): void => this.#options.onNotice(String(error)),
    });
    try {
      await this.#attach(stream);
    } catch (error) {
      if (this.#stream === stream && !this.#lifetime.isDisposed) {
        this.#stream = undefined;
        stream.close();
        this.#setState("Unavailable · Reconnect to retry", false);
        this.#options.onNotice(`${this.seat}: ${failureText(error)}`);
      }
    }
  }

  async #attach(stream: BrowserWire): Promise<void> {
    await stream.ready;
    if (this.#stream !== stream || this.#lifetime.isDisposed) {
      return;
    }
    // Fit after the pane's surrounding controls are in place, without waiting for ResizeObserver delivery.
    this.terminal.resize();
    const ack = await attachBrowserViewport(
      stream,
      { seat: this.seat, ...this.terminal.size() },
      {
        isControl: this.#options.session.mode === "control",
        shouldResizeCanonical: this.#options.shouldResizeCanonical,
        terminal: this.terminal,
      },
    );
    if (this.#stream !== stream || this.#lifetime.isDisposed) {
      return;
    }
    applyBrowserViewportSize(this.terminal, ack);
    await this.terminal.painted();
    if (this.#stream !== stream || this.#lifetime.isDisposed) {
      return;
    }
    this.#setState("Live", true);
    this.#scheduleResize();
  }

  #event(event: SeatEventMessage): void {
    if (event.seat !== this.seat) {
      return;
    }
    if (event.kind === "output" && event.chunk !== undefined) {
      this.terminal.write(event.chunk, event);
    }
    if (event.kind === "exit") {
      const stream = this.#stream;
      this.#stream = undefined;
      this.#setState("Stream ended", false);
      stream?.close();
    }
    if (event.kind === "diverged") {
      this.#options.onNotice(`${this.seat}: This pane fell behind. Reconnect for the current screen.`);
      this.#stream?.close();
    }
  }

  #scheduleResize(): void {
    clearTimeout(this.#resize);
    const stream = this.#stream;
    this.#resize = setTimeout(() => {
      if (this.#stream === stream && stream !== undefined && this.#isAttached && this.#isVisible) {
        void resizeBrowserViewport(
          stream,
          { seat: this.seat, ...this.terminal.size() },
          {
            isControl: this.#options.session.mode === "control",
            shouldResizeCanonical: this.#options.shouldResizeCanonical,
            terminal: this.terminal,
          },
        )
          .then(() => {
            if (this.#stream === stream && !this.#lifetime.isDisposed) {
              this.#options.onState(this);
            }
          })
          .catch((error: unknown) => {
            if (this.#stream === stream && !this.#lifetime.isDisposed) {
              this.#options.onNotice(String(error));
            }
          });
      }
    }, RESIZE_DELAY_MS);
  }

  setVisible(isVisible: boolean): void {
    this.#isVisible = isVisible;
    this.terminal.setVisible(isVisible);
  }

  dispose(): void {
    this.#lifetime.isDisposed = true;
    clearTimeout(this.#resize);
    this.#isAttached = false;
    const stream = this.#stream;
    this.#stream = undefined;
    stream?.close();
    this.terminal.dispose();
  }
}
