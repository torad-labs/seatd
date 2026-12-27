import type { ToldProcess } from "@seatd/protocol/process-events";

/** What a caller that is slow to come back may still read. One further behind begins again. */
const KEPT = 4096;
/** The most one answer carries, well inside a frame. */
const ANSWERED = 512;

/** What happened below one process, numbered from the watch's beginning. */
class ProcessWatch {
  readonly id: string;
  readonly #kept: ToldProcess[] = [];
  /** The number of the first event kept. */
  #first = 0;
  #there = 0;
  #limit = Number.POSITIVE_INFINITY;
  readonly #waiting = new Set<() => void>();

  constructor(id: string) {
    this.id = id;
  }

  get next(): number {
    return this.#first + this.#kept.length;
  }

  /** How many of the first events say what was there when the watch began. */
  get there(): number {
    return this.#there;
  }

  /** All that was there has been added. It is kept whole beside what follows, however much it is. */
  begun(): void {
    this.#there = this.next;
    this.#limit = this.#there + KEPT;
  }

  /** Calls `hear` at each event, until what this gives back is called. */
  onEvent(hear: () => void): () => void {
    this.#waiting.add(hear);
    return (): void => {
      this.#waiting.delete(hear);
    };
  }

  add(event: ToldProcess): void {
    this.#kept.push(event);
    if (this.#kept.length > this.#limit) {
      this.#kept.shift();
      this.#first += 1;
    }
    for (const hear of this.#waiting) {
      hear();
    }
  }

  /** What came after, or undefined when some of it is no longer kept. */
  after(cursor: number): readonly ToldProcess[] | undefined {
    if (cursor < this.#first || cursor > this.next) {
      return undefined;
    }
    return this.#kept.slice(cursor - this.#first, cursor - this.#first + ANSWERED);
  }
}

export { ProcessWatch };
