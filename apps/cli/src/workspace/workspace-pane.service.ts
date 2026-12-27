import { describeFailure } from "@seatd/client/client-failure";
import type { ClientEvent, SeatdClient, WriteRequest } from "@seatd/client/seatd-client";
import type { ViewportInput } from "@seatd/protocol/viewport-input";
import type { WorkspacePaneRect } from "@seatd/protocol/workspace-geometry";
import { RioScreen } from "@seatd/screen-engine";
import { detailOf } from "../session/attach-end.policy.ts";
import { chooseInputCodec, type InputCodec } from "../session/input-codec.policy.ts";
import type { WorkspaceInputTarget } from "./workspace-input.policy.ts";
import { attachWorkspaceViewport, resizeWorkspaceViewport } from "./workspace-viewport.service.ts";

const RECONNECT_MS = 1000;
const MAX_PENDING_INPUT = 131_072;
interface PendingInput {
  readonly bytes: Uint8Array;
  readonly target: WorkspaceInputTarget;
  resolve(): void;
  reject(error: unknown): void;
}
interface WorkspacePaneOptions {
  readonly rect: WorkspacePaneRect;
  readonly isReadOnly: boolean;
  open(): Promise<SeatdClient>;
  changed(): Promise<void>;
}
/** One independent viewport connection, parser and acknowledged local geometry per pane. */
class WorkspacePaneView implements Disposable {
  readonly screen: RioScreen;
  readonly lifetime = Symbol("workspace pane view");
  epoch = 0;
  rect: WorkspacePaneRect;
  error: string | undefined;
  activity = "unknown";
  viewport: ViewportInput | undefined;
  private readonly options: WorkspacePaneOptions;
  private client: SeatdClient | undefined;
  private codec: InputCodec | undefined;
  private generation = 0;
  private paintedGeneration = -1;
  private readonly state: { isClosed: boolean; isReady: boolean } = { isClosed: false, isReady: false };
  private hasCompletePaint = false;
  private pendingViewport: ViewportInput | undefined;
  private pump: Promise<void> = Promise.resolve();
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly pendingInput: PendingInput[] = [];
  private pendingBytes = 0;
  private resizeQueue: Promise<void> = Promise.resolve();

  constructor(options: WorkspacePaneOptions) {
    this.options = options;
    this.rect = options.rect;
    this.screen = new RioScreen({ cols: this.rect.cols, rows: this.rect.rows, scrollback: 0 });
  }
  get isReady(): boolean {
    return this.state.isReady;
  }
  set isReady(isReady: boolean) {
    this.state.isReady = isReady;
  }
  start(): void {
    this.pump = this.run();
  }
  target(): WorkspaceInputTarget {
    return {
      paneId: this.rect.paneId,
      seat: this.rect.seat,
      lifetime: this.lifetime,
      epoch: this.epoch,
      rect: this.rect,
      viewport: this.viewport,
      isReady: this.isReady,
      isBracketedPaste: this.screen.mode().isBracketedPaste,
    };
  }
  markDrained(generation: number): void {
    if (
      generation === this.generation &&
      this.paintedGeneration === generation &&
      this.hasCompletePaint &&
      !this.state.isClosed &&
      this.error === undefined
    ) {
      this.isReady = true;
      const pending = this.pendingInput.splice(0);
      this.pendingBytes = 0;
      for (const pendingWrite of pending) {
        void this.write(pendingWrite.bytes, pendingWrite.target).then(
          pendingWrite.resolve,
          pendingWrite.reject,
        );
      }
    }
  }
  get paintGeneration(): number {
    return this.generation;
  }
  async write(bytes: Uint8Array, target: WorkspaceInputTarget): Promise<void> {
    if (
      this.state.isClosed ||
      this.error !== undefined ||
      this.lifetime !== target.lifetime ||
      this.epoch !== target.epoch ||
      this.rect.seat !== target.seat ||
      this.rect.paneId !== target.paneId
    ) {
      return;
    }
    if (!this.isReady || this.client === undefined || this.codec === undefined) {
      if (this.pendingBytes + bytes.length > MAX_PENDING_INPUT) {
        throw new Error("input queue is full while the pane waits for terminal receipt");
      }
      this.pendingBytes += bytes.length;
      return new Promise<void>((resolve, reject) => {
        this.pendingInput.push({ bytes: bytes.slice(), target, resolve, reject });
      });
    }
    const raw = this.codec.read(bytes);
    let request: WriteRequest = { seat: this.rect.seat, bytes: raw };
    if (this.codec.encoding !== undefined) {
      request = { seat: this.rect.seat, bytes: this.codec.carry(raw), encoding: this.codec.encoding };
    }
    const result = await this.client.write(request);
    if (!result.ok) {
      this.error = describeFailure(result.error);
      await this.options.changed();
    }
  }
  resize(rect: WorkspacePaneRect, shouldForce = false): void {
    const didResize = this.rect.cols !== rect.cols || this.rect.rows !== rect.rows;
    this.rect = rect;
    this.isReady = false;
    if (!(didResize || shouldForce)) {
      return;
    }
    this.generation += 1;
    const { generation, client } = this;
    this.hasCompletePaint = false;
    this.resizeQueue = this.resizeQueue.then(async () => {
      // A completed handshake sends the latest rectangle. Never drain a previous connection's
      // resize queue into the new episode or send dimensions superseded before dispatch.
      if (
        this.state.isClosed ||
        client === undefined ||
        client !== this.client ||
        generation !== this.generation
      ) {
        return;
      }
      const result = await resizeWorkspaceViewport(client, {
        rect,
        generation,
        isReadOnly: this.options.isReadOnly,
      });
      if (!result.ok && client === this.client && generation === this.generation) {
        this.error = describeFailure(result.error);
        await this.options.changed();
      }
    });
  }
  [Symbol.dispose](): void {
    if (this.state.isClosed) {
      return;
    }
    this.state.isClosed = true;
    for (const pendingWrite of this.pendingInput.splice(0)) {
      pendingWrite.resolve();
    }
    this.pendingBytes = 0;
    this.isReady = false;
    clearTimeout(this.retry);
    this.client?.close();
    void this.pump.then(
      (): void => this.screen[Symbol.dispose](),
      (error: unknown): void => {
        this.error = detailOf(error);
        this.screen[Symbol.dispose]();
      },
    );
  }
  private async run(): Promise<void> {
    try {
      await this.connectAndObserve();
    } catch (error) {
      this.error = detailOf(error);
    }
    this.isReady = false;
    this.epoch += 1;
    for (const pendingWrite of this.pendingInput.splice(0)) {
      pendingWrite.resolve();
    }
    this.pendingBytes = 0;
    this.client?.close();
    this.client = undefined;
    if (!this.state.isClosed) {
      await this.options.changed();
      if (this.state.isClosed) {
        return;
      }
      this.retry = setTimeout(() => {
        if (!this.state.isClosed) {
          this.start();
        }
      }, RECONNECT_MS);
    }
  }
  private async connectAndObserve(): Promise<void> {
    const client = await this.options.open();
    if (this.state.isClosed) {
      client.close();
      return;
    }
    this.client = client;
    const { rect } = this;
    const attached = await attachWorkspaceViewport(client, { ...this.options, rect });
    if (!attached.ok) {
      throw new Error(describeFailure(attached.error));
    }
    if (this.state.isClosed) {
      return;
    }
    this.codec = chooseInputCodec(attached.value.writeEncodings);
    this.error = undefined;
    this.paintedGeneration = -1;
    this.hasCompletePaint = false;
    // A resize during the handshake must be acknowledged on this connection too.
    const latest = this.rect;
    this.rect = rect;
    this.resize(latest, true);
    for await (const event of client.events()) {
      if (this.state.isClosed) {
        return;
      }
      client.pauseReads();
      try {
        if (event.seat === rect.seat) {
          await this.onEvent(event);
        }
      } finally {
        if (!this.state.isClosed) {
          client.resumeReads();
        }
      }
    }
    throw new Error(client.failure?.reason ?? "connection closed; reconnecting");
  }
  private async onEvent(event: ClientEvent): Promise<void> {
    if (event.kind === "exit") {
      if (event.exitCode === undefined) {
        throw new Error("observer ended; reconnecting");
      }
      throw new Error(`program exited (${event.exitCode}); waiting for restart`);
    }
    if (event.kind === "diverged") {
      this.isReady = false;
      this.hasCompletePaint = false;
      return;
    }
    if (event.kind !== "output") {
      return;
    }
    if (event.viewportPaint === "start" || event.viewportPaint === "complete") {
      this.isReady = false;
      this.pendingViewport = undefined;
      const grid = event.localViewport;
      if (grid !== undefined) {
        this.screen.resize(grid.cols, grid.rows);
        this.paintedGeneration = grid.generation;
      }
    }
    if (event.chunk !== undefined) {
      this.screen.feed(new TextEncoder().encode(event.chunk));
    }
    if (event.viewportInput !== undefined) {
      this.pendingViewport = event.viewportInput;
    }
    if (event.viewportPaint === "end" || event.viewportPaint === "complete") {
      this.hasCompletePaint = true;
      this.viewport = this.pendingViewport;
      await this.options.changed();
    }
  }
}

export { WorkspacePaneView };
