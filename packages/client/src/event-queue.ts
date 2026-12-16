/** How much a queue holds before it refuses the next event: whichever of the two is reached first. */
interface EventQueueLimits {
  /** Most events buffered at once. */
  readonly maxEvents: number;
  /** Most weight buffered at once, the sum of what each `push` said its event weighs. */
  readonly maxWeight: number;
}

/** What `push` did with an event. `overflow` means the queue is full and has stopped accepting for good. */
type PushOutcome = "accepted" | "overflow" | "ended";

interface Buffered<Event> {
  readonly event: Event;
  readonly weight: number;
}

/**
 * A queue with one producer and one consumer: the socket pushes, the caller's `for await` pulls.
 * Events that arrive before anyone is reading are buffered, so nothing between the attach
 * acknowledgement and the first read is lost.
 *
 * The buffer is bounded by count and by weight. An event that would pass either bound is not
 * admitted, and neither is anything after it: a queue that skipped one event and kept going would
 * hand its reader a stream with a silent gap. The producer is told (`overflow`) and ends the
 * stream with the reason; what was admitted before it is still handed over, in order.
 *
 * One consumer at a time. A second concurrent iterator would take the first one's place.
 */
class EventQueue<Event> {
  readonly #limits: EventQueueLimits | undefined;
  readonly #buffered: Buffered<Event>[] = [];
  #bufferedWeight = 0;
  #waiting: ((event: Event | undefined) => void) | undefined;
  #isEnded: boolean;
  #consumer = 0;

  constructor(limits?: EventQueueLimits) {
    this.#limits = limits;
    this.#isEnded = false;
  }

  /** Adds an event, `weight` being what it costs to hold (bytes, for a queue limited by weight). */
  push(event: Event, weight = 0): PushOutcome {
    if (this.#isEnded) {
      return "ended";
    }
    const waiting = this.#waiting;
    if (waiting === undefined) {
      if (this.#wouldOverflow(weight)) {
        this.end();
        return "overflow";
      }
      this.#buffered.push({ event, weight });
      this.#bufferedWeight += weight;
      return "accepted";
    }
    this.#waiting = undefined;
    waiting(event);
    return "accepted";
  }

  /** Ends the stream. Whatever is already buffered is still handed over first. */
  end(): void {
    if (this.#isEnded) {
      return;
    }
    this.#isEnded = true;
    const waiting = this.#waiting;
    if (waiting === undefined) {
      return;
    }
    this.#waiting = undefined;
    waiting(undefined);
  }

  #wouldOverflow(weight: number): boolean {
    const limits = this.#limits;
    if (limits === undefined) {
      return false;
    }
    return this.#buffered.length + 1 > limits.maxEvents || this.#bufferedWeight + weight > limits.maxWeight;
  }

  #take(): Event | undefined {
    const taken = this.#buffered.shift();
    if (taken === undefined) {
      return undefined;
    }
    this.#bufferedWeight -= taken.weight;
    return taken.event;
  }

  async *events(): AsyncGenerator<Event, void, void> {
    this.#consumer += 1;
    const consumer = this.#consumer;
    const previous = this.#waiting;
    this.#waiting = undefined;
    previous?.(undefined);
    while (consumer === this.#consumer) {
      const buffered = this.#take();
      if (buffered === undefined) {
        if (this.#isEnded) {
          return;
        }
        const arrived = await new Promise<Event | undefined>((resolve) => {
          this.#waiting = resolve;
        });
        if (arrived === undefined) {
          return;
        }
        yield arrived;
      } else {
        yield buffered;
      }
    }
  }
}

export { EventQueue, type EventQueueLimits, type PushOutcome };
