import type { ClientEvent, SeatdClient } from "@seatd/client/seatd-client";
import { isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import { assessedActivityState } from "@seatd/protocol/status-activity";
import { SUBSCRIBE_EVENTS_CAPABILITY } from "@seatd/protocol/verb-subscribe-events";
import type { WorkspacePaneView } from "./workspace-pane.service.ts";

/** The layout clock while the stream is live. The daemon announces no layout change, so the layout is re-read. */
const LAYOUT_REFRESH_MS = 5000;
/** The clock without the stream: layout and every pane's status, the path a daemon without the stream keeps. */
const STATUS_REFRESH_MS = 1000;

/** What the viewer holds of one pane seat: its activity once known, and how many facts it has heard of it. */
interface SeatActivity {
  activity: string | undefined;
  epoch: number;
}
interface WorkspaceActivityOptions {
  /** The viewer's panes as they are now. */
  panes(): Iterable<WorkspacePaneView>;
  open(): Promise<SeatdClient>;
  client(): SeatdClient;
  changed(): Promise<void>;
  failed(error: unknown): void;
}
/**
 * A viewer's pane activity, as the daemon publishes it on one `subscribe-events` stream. A keyed `status` read
 * fills in a pane seat the stream has said nothing of yet, and every pane seat after the stream reports a loss;
 * a read never overrides a fact heard while it was in flight. A daemon that offers no stream keeps the older
 * path: every pane's status on the one-second clock.
 */
class WorkspaceActivity implements Disposable {
  private readonly options: WorkspaceActivityOptions;
  private readonly seats = new Map<string, SeatActivity>();
  private readonly reading = new Set<string>();
  private readonly state: { isLive: boolean; isDisposed: boolean; hasLoss: boolean } = {
    isLive: false,
    isDisposed: false,
    hasLoss: false,
  };
  private stream: SeatdClient | undefined;
  private following: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(options: WorkspaceActivityOptions) {
    this.options = options;
  }
  /** Opens the stream when the daemon offers it, and runs `refresh` on the clock until disposal. */
  start(client: SeatdClient, refresh: () => Promise<void>): void {
    this.follow(client);
    this.schedule(refresh);
  }
  /** Runs `refresh` on the clock, each run after the one before has settled. */
  private schedule(refresh: () => Promise<void>): void {
    if (this.state.isDisposed) {
      return;
    }
    let period = STATUS_REFRESH_MS;
    if (this.state.isLive) {
      period = LAYOUT_REFRESH_MS;
    }
    this.timer = setTimeout(() => {
      void refresh().then(
        () => this.schedule(refresh),
        (error: unknown) => {
          this.options.failed(error);
          this.schedule(refresh);
        },
      );
    }, period);
  }
  /** The clock's read: opens the stream when the daemon offers it, and reads by key what the stream left unknown. */
  async observe(client: SeatdClient): Promise<void> {
    if (this.state.isLive) {
      if (this.state.hasLoss) {
        this.state.hasLoss = false;
        this.invalidate();
      }
      await this.track(client);
      return;
    }
    this.follow(client);
    this.seats.clear();
    await this.track(client);
  }
  /** The panes changed: a new pane takes its seat's known activity, or reads it once while the stream is live. */
  adopt(): void {
    if (this.state.isLive) {
      void this.track(this.options.client()).catch((error: unknown) => this.options.failed(error));
    }
  }
  /** Opens the stream when the daemon offers it and none is open or opening. */
  private follow(client: SeatdClient): void {
    if (
      this.following !== undefined ||
      this.state.isDisposed ||
      !isCapabilityAdvertised(client.hello.capabilities, SUBSCRIBE_EVENTS_CAPABILITY)
    ) {
      return;
    }
    // A stream that cannot open or that ends leaves the clock's keyed reads in its place until it reopens.
    this.following = this.listen()
      .catch((error: unknown) => this.options.failed(error))
      .finally(() => {
        this.state.isLive = false;
        this.stream?.close();
        this.stream = undefined;
        this.following = undefined;
      });
  }
  [Symbol.dispose](): void {
    this.state.isDisposed = true;
    this.state.isLive = false;
    clearTimeout(this.timer);
    this.stream?.close();
    this.seats.clear();
  }
  private async listen(): Promise<void> {
    const stream = await this.options.open();
    this.stream = stream;
    if (this.state.isDisposed) {
      return;
    }
    const accepted = await stream.subscribeEvents({ scope: "all" });
    if (!accepted.ok || this.state.isDisposed) {
      return;
    }
    // What was read before the stream opened is no history of it: every pane seat is read again.
    this.state.isLive = true;
    this.invalidate();
    this.adopt();
    for await (const event of stream.events()) {
      if (this.state.isDisposed) {
        return;
      }
      this.heard(event);
    }
  }
  private heard(event: ClientEvent): void {
    if (event.kind === "diverged") {
      // The daemon dropped this stream's activity for some seat: every pane seat is read now, and again on the
      // next tick, once the daemon has drained the stream. The daemon sends one notice per overflow.
      this.state.hasLoss = true;
      this.invalidate();
      this.adopt();
      return;
    }
    if (
      event.kind !== "activity" &&
      event.kind !== "spawned" &&
      event.kind !== "output" &&
      event.kind !== "exit"
    ) {
      return;
    }
    const known = this.seats.get(event.seat);
    if (known === undefined || event.activity === undefined) {
      return;
    }
    known.epoch += 1;
    known.activity = event.activity;
    this.show(event.seat, event.activity);
  }
  private invalidate(): void {
    for (const known of this.seats.values()) {
      known.activity = undefined;
      known.epoch += 1;
    }
  }
  private async track(client: SeatdClient): Promise<void> {
    const seats = new Set([...this.options.panes()].map((view) => view.rect.seat));
    for (const seat of this.seats.keys()) {
      if (!seats.has(seat)) {
        this.seats.delete(seat);
      }
    }
    const unknown: string[] = [];
    for (const seat of seats) {
      const known = this.seats.get(seat);
      if (known?.activity === undefined) {
        unknown.push(seat);
      } else {
        this.show(seat, known.activity);
      }
    }
    await Promise.all(
      unknown.filter((seat) => !this.reading.has(seat)).map((seat) => this.read(client, seat)),
    );
  }
  private async read(client: SeatdClient, seat: string): Promise<void> {
    let known = this.seats.get(seat);
    if (known === undefined) {
      known = { activity: undefined, epoch: 0 };
      this.seats.set(seat, known);
    }
    const { epoch } = known;
    this.reading.add(seat);
    try {
      const result = await client.status(seat);
      if (this.state.isDisposed || this.seats.get(seat) !== known || known.epoch !== epoch) {
        return;
      }
      let activity = "unknown";
      if (result.ok && result.value.activity !== undefined) {
        activity = assessedActivityState(result.value.activity);
      }
      // A failed read shows the seat unknown and leaves it to the next tick.
      if (result.ok) {
        known.activity = activity;
      }
      this.show(seat, activity);
    } finally {
      this.reading.delete(seat);
    }
  }
  private show(seat: string, activity: string): void {
    let hasChanged = false;
    for (const view of this.options.panes()) {
      if (view.rect.seat === seat && view.activity !== activity) {
        view.activity = activity;
        hasChanged = true;
      }
    }
    if (hasChanged && !this.state.isDisposed) {
      void this.options.changed().catch((error: unknown) => this.options.failed(error));
    }
  }
}

export { WorkspaceActivity };
