/**
 * A queue with one producer and one consumer: the socket pushes, the caller's `for await` pulls.
 * Events that arrive before anyone is reading are buffered, so nothing between the attach
 * acknowledgement and the first read is lost.
 *
 * One consumer at a time. A second concurrent iterator would take the first one's place.
 */
class EventQueue<Event> {
  readonly #buffered: Event[] = [];
  #waiting: ((event: Event | undefined) => void) | undefined;
  #isEnded: boolean;
  #consumer = 0;

  constructor() {
    this.#isEnded = false;
  }

  push(event: Event): void {
    if (this.#isEnded) {
      return;
    }
    const waiting = this.#waiting;
    if (waiting === undefined) {
      this.#buffered.push(event);
      return;
    }
    this.#waiting = undefined;
    waiting(event);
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

  async *events(): AsyncGenerator<Event, void, void> {
    this.#consumer += 1;
    const consumer = this.#consumer;
    const previous = this.#waiting;
    this.#waiting = undefined;
    previous?.(undefined);
    while (consumer === this.#consumer) {
      const buffered = this.#buffered.shift();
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

export { EventQueue };
