import { describeFailure } from "@seatd/client/client-failure";
import type { ClientEvent, SeatdClient } from "@seatd/client/seatd-client";
import { isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import { assessedActivityState } from "@seatd/protocol/status-activity";
import { SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY } from "@seatd/protocol/subscribe-events-filter";
import {
  SUBSCRIBE_EVENTS_CAPABILITY,
  type SubscribeEventsArguments,
} from "@seatd/protocol/verb-subscribe-events";
import type { WorkspacePaneView } from "./workspace-pane.service.ts";

/** The clock while the stream is live: the layout, and each pane seat with no known word or an unclear one. */
const LAYOUT_REFRESH_MS = 5000;
/** The clock without the stream: layout and every pane's status, the path a daemon without the stream keeps. */
const STATUS_REFRESH_MS = 1000;
/**
 * The stream's one ambiguous word. The daemon publishes an unknown assessment as working and sends a word only
 * when it changes, so without what the daemon assessed beside it, only a keyed read tells work from nothing observed.
 */
const AMBIGUOUS = "working";

type StatusResult = Awaited<ReturnType<SeatdClient["status"]>>;
/** What the viewer holds of one pane seat. */
interface SeatActivity {
  /** What the pane shows: the daemon's assessed word, undefined until known. */
  activity: string | undefined;
  /** The stream's word for the seat is the ambiguous one, and the stream will not say when what it means changes. */
  isUnclear: boolean;
  /** How many facts and losses have been heard of the seat: a read begun before one is not its answer. */
  epoch: number;
}
/**
 * The stream a viewer asks for: what the daemon assessed and no output events, where the daemon can say what it
 * assessed, else every event, whose words are all an older daemon says.
 */
function requestOf(stream: SeatdClient): SubscribeEventsArguments {
  if (isCapabilityAdvertised(stream.hello.capabilities, SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY)) {
    return { scope: "all", filter: { kinds: ["spawned", "activity", "exit"], assessed: true } };
  }
  return { scope: "all" };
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
 * A viewer's pane activity, as the daemon publishes it on one `subscribe-events` stream. The pane shows the
 * daemon's assessed word, as `status` and the roster do, and the stream carries that word where the daemon offers
 * `subscribe-events-assessed`. A keyed `status` read fills in a seat the stream has said nothing of, one whose program
 * has just started, and every seat after the stream reports a loss; one that brings no activity is made again on the
 * clock. An older daemon's stream says idle, waiting and dead outright, and each seat it calls working is read once
 * when it says so and then on the clock. A read never overrides a fact heard while it was in flight. A daemon that
 * offers no stream keeps the oldest path: every pane's status on the one-second clock.
 */
class WorkspaceActivity implements Disposable {
  private readonly options: WorkspaceActivityOptions;
  private readonly seats = new Map<string, SeatActivity>();
  private readonly reading = new Set<string>();
  private readonly state: {
    isLive: boolean;
    /** The live stream carries what the daemon assessed. */
    isAssessed: boolean;
    isDisposed: boolean;
    hasLoss: boolean;
    isTicking: boolean;
  } = {
    isLive: false,
    isAssessed: false,
    isDisposed: false,
    hasLoss: false,
    isTicking: false,
  };
  private stream: SeatdClient | undefined;
  private following: Promise<void> | undefined;
  /** The connection whose daemon refused the stream: it is not asked again until the viewer reconnects. */
  private refusedBy: SeatdClient | undefined;
  private refresh: (() => Promise<void>) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(options: WorkspaceActivityOptions) {
    this.options = options;
  }
  /** Opens the stream when the daemon offers it, and runs `refresh` on the clock until disposal. */
  start(client: SeatdClient, refresh: () => Promise<void>): void {
    this.refresh = refresh;
    this.follow(client);
    this.schedule();
  }
  /** The clock's read: opens the stream when the daemon offers it, and reads by key what the stream cannot say. */
  async observe(client: SeatdClient): Promise<void> {
    if (this.state.isLive) {
      if (this.state.hasLoss) {
        this.state.hasLoss = false;
        this.invalidate();
      }
      await this.track(client, { isTick: true });
      return;
    }
    this.follow(client);
    this.seats.clear();
    await this.track(client, { isTick: true });
  }
  /** The panes changed: a new pane takes its seat's known activity, or reads it once while the stream is live. */
  adopt(): void {
    if (this.state.isLive) {
      void this.track(this.options.client(), { isTick: false }).catch((error: unknown) =>
        this.options.failed(error),
      );
    }
  }
  [Symbol.dispose](): void {
    this.state.isDisposed = true;
    this.state.isLive = false;
    clearTimeout(this.timer);
    this.stream?.close();
    this.seats.clear();
  }
  /** Arms the next tick at the period the stream's state calls for. */
  private schedule(): void {
    const { refresh } = this;
    if (this.state.isDisposed || refresh === undefined) {
      return;
    }
    clearTimeout(this.timer);
    let period = STATUS_REFRESH_MS;
    if (this.state.isLive) {
      period = LAYOUT_REFRESH_MS;
    }
    this.timer = setTimeout(() => {
      this.state.isTicking = true;
      void refresh().then(
        () => this.ticked(),
        (error: unknown) => {
          this.options.failed(error);
          this.ticked();
        },
      );
    }, period);
  }
  private ticked(): void {
    this.state.isTicking = false;
    this.schedule();
  }
  /** Opens the stream when the daemon offers it, none is open or opening, and this connection has not refused it. */
  private follow(client: SeatdClient): void {
    if (
      this.following !== undefined ||
      this.state.isDisposed ||
      client === this.refusedBy ||
      !isCapabilityAdvertised(client.hello.capabilities, SUBSCRIBE_EVENTS_CAPABILITY)
    ) {
      return;
    }
    // A stream that cannot open or that ends puts the one-second keyed reads in its place at once.
    this.following = this.listen(client)
      .catch((error: unknown) => this.options.failed(error))
      .finally(() => {
        this.state.isLive = false;
        this.stream?.close();
        this.stream = undefined;
        this.following = undefined;
        if (!this.state.isTicking) {
          this.schedule();
        }
      });
  }
  private async listen(client: SeatdClient): Promise<void> {
    const stream = await this.options.open();
    this.stream = stream;
    if (this.state.isDisposed) {
      return;
    }
    const accepted = await stream.subscribeEvents(requestOf(stream));
    if (this.state.isDisposed) {
      return;
    }
    if (!accepted.ok) {
      if (accepted.error.kind !== "refused") {
        throw new Error(`pane activity stream lost: ${describeFailure(accepted.error)}`);
      }
      // The daemon's scoped observers are shared and capped; a refusal stands until the viewer reconnects.
      this.refusedBy = client;
      this.options.failed(new Error(`pane activity stream refused: ${describeFailure(accepted.error)}`));
      return;
    }
    // What was read before the stream opened is no history of it: every pane seat is read again.
    this.state.isLive = true;
    this.state.isAssessed = accepted.value.filter?.assessed === true;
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
      // The daemon dropped this stream's events for some seat: every pane seat is read now, and again on the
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
    const word = event.assessedActivity ?? event.activity;
    const isAmbiguous = word === AMBIGUOUS && event.assessedActivity === undefined;
    if (known === undefined || word === undefined || (isAmbiguous && known.isUnclear)) {
      return;
    }
    known.epoch += 1;
    known.isUnclear = isAmbiguous && !this.state.isAssessed;
    if (isAmbiguous) {
      known.activity = undefined;
      this.adopt();
      return;
    }
    known.activity = word;
    this.show(event.seat, word);
  }
  private invalidate(): void {
    for (const known of this.seats.values()) {
      known.activity = undefined;
      known.epoch += 1;
    }
  }
  /** Reads each pane seat whose word is unknown and, on a tick, each whose word from the stream is unclear. */
  private async track(client: SeatdClient, options: { readonly isTick: boolean }): Promise<void> {
    const seats = new Set([...this.options.panes()].map((view) => view.rect.seat));
    for (const seat of this.seats.keys()) {
      if (!seats.has(seat)) {
        this.seats.delete(seat);
      }
    }
    const due: string[] = [];
    for (const seat of seats) {
      const known = this.seats.get(seat);
      if (known?.activity !== undefined) {
        this.show(seat, known.activity);
      }
      if (known?.activity === undefined || (options.isTick && known.isUnclear)) {
        due.push(seat);
      }
    }
    await Promise.all(due.filter((seat) => !this.reading.has(seat)).map((seat) => this.read(client, seat)));
  }
  private async read(client: SeatdClient, seat: string): Promise<void> {
    let known = this.seats.get(seat);
    if (known === undefined) {
      known = { activity: undefined, isUnclear: false, epoch: 0 };
      this.seats.set(seat, known);
    }
    const { epoch } = known;
    this.reading.add(seat);
    let result: StatusResult;
    try {
      result = await client.status(seat);
    } finally {
      this.reading.delete(seat);
    }
    if (this.state.isDisposed || this.seats.get(seat) !== known) {
      return;
    }
    if (known.epoch !== epoch) {
      // A fact or a loss came meanwhile. A fact answers the seat; a loss or a working word leaves it to read again.
      if (known.activity === undefined && !this.reading.has(seat)) {
        await this.read(this.options.client(), seat);
      }
      return;
    }
    this.answered(seat, known, result);
  }
  private answered(seat: string, known: SeatActivity, result: StatusResult): void {
    if (!result.ok || result.value.activity === undefined) {
      // A read that failed, or that the daemon answered before its own reading of the seat was done, shows the seat
      // unknown and leaves it to the next tick: the stream says nothing when that reading changes nothing. The word
      // held until now goes too, so no tick or layout change shows it again before a read brings one.
      known.activity = undefined;
      this.show(seat, "unknown");
      return;
    }
    const { activity } = result.value;
    known.activity = assessedActivityState(activity);
    known.isUnclear = activity.state === AMBIGUOUS && !this.state.isAssessed;
    this.show(seat, known.activity);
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
