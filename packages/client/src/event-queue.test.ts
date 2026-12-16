import { describe, expect, test } from "bun:test";
import { EventQueue } from "./event-queue.ts";

interface Tick {
  readonly seq: number;
}

async function takeAll(queue: EventQueue<Tick>): Promise<readonly Tick[]> {
  const taken: Tick[] = [];
  for await (const tick of queue.events()) {
    taken.push(tick);
  }
  return taken;
}

describe("replacement event readers", () => {
  test("a replacement reader finishes the old reader and owns later events", async () => {
    const queue = new EventQueue<Tick>();
    const first = queue.events();
    const firstRead = first.next();
    const second = queue.events();
    const secondRead = second.next();
    expect(await firstRead).toEqual({ done: true, value: undefined });
    queue.push({ seq: 1 });
    expect(await secondRead).toEqual({ done: false, value: { seq: 1 } });
    queue.end();
    expect(await second.next()).toEqual({ done: true, value: undefined });
  });
});

describe("the event queue", () => {
  test("events pushed before anyone reads are buffered, not dropped", async () => {
    const queue = new EventQueue<Tick>();
    queue.push({ seq: 1 });
    queue.push({ seq: 2 });
    queue.end();
    expect(await takeAll(queue)).toEqual([{ seq: 1 }, { seq: 2 }]);
  });

  test("a reader waiting on an empty queue is handed the next event", async () => {
    const queue = new EventQueue<Tick>();
    const iterator = queue.events();
    const waiting = iterator.next();
    queue.push({ seq: 1 });
    expect(await waiting).toEqual({ done: false, value: { seq: 1 } });
  });

  test("ending the queue finishes a reader that is waiting", async () => {
    const queue = new EventQueue<Tick>();
    const iterator = queue.events();
    const waiting = iterator.next();
    queue.end();
    expect(await waiting).toEqual({ done: true, value: undefined });
  });

  test("whatever was buffered is handed over before the end", async () => {
    const queue = new EventQueue<Tick>();
    queue.push({ seq: 1 });
    queue.end();
    expect(await takeAll(queue)).toEqual([{ seq: 1 }]);
  });

  test("an event pushed after the end is ignored", async () => {
    const queue = new EventQueue<Tick>();
    queue.end();
    queue.push({ seq: 1 });
    expect(await takeAll(queue)).toEqual([]);
  });

  test("ending twice is the same as ending once", async () => {
    const queue = new EventQueue<Tick>();
    queue.end();
    queue.end();
    expect(await takeAll(queue)).toEqual([]);
  });

  test("events keep their arrival order across waiting and buffering", async () => {
    const queue = new EventQueue<Tick>();
    const taken = takeAll(queue);
    queue.push({ seq: 1 });
    queue.push({ seq: 2 });
    queue.push({ seq: 3 });
    queue.end();
    expect(await taken).toEqual([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
  });
});

/** The bounds the small cases below are written against. */
const SMALL_BOUND = 2;
const WEIGHT_BOUND = 10;
const HEAVY = 6;
const LIGHTER = 5;
const MANY = 50;
const ROOMY = 100;

describe("a bounded event queue", () => {
  test("an event past the count bound is refused, and what was admitted is still handed over in order", async () => {
    const queue = new EventQueue<Tick>({ maxEvents: SMALL_BOUND, maxWeight: ROOMY * ROOMY });
    expect(queue.push({ seq: 1 })).toBe("accepted");
    expect(queue.push({ seq: 2 })).toBe("accepted");
    expect(queue.push({ seq: 3 })).toBe("overflow");
    expect(queue.push({ seq: 4 })).toBe("ended");
    expect(await takeAll(queue)).toEqual([{ seq: 1 }, { seq: 2 }]);
  });

  test("an event past the weight bound is refused even when the count is low", async () => {
    const queue = new EventQueue<Tick>({ maxEvents: ROOMY, maxWeight: WEIGHT_BOUND });
    expect(queue.push({ seq: 1 }, HEAVY)).toBe("accepted");
    expect(queue.push({ seq: 2 }, LIGHTER)).toBe("overflow");
    expect(await takeAll(queue)).toEqual([{ seq: 1 }]);
  });

  test("a reader that keeps up never reaches the bound, however many events pass", async () => {
    const queue = new EventQueue<Tick>({ maxEvents: SMALL_BOUND, maxWeight: WEIGHT_BOUND });
    const taken = takeAll(queue);
    for (let seq = 1; seq <= MANY; seq += 1) {
      expect(queue.push({ seq }, HEAVY)).toBe("accepted");
      await Bun.sleep(0);
    }
    queue.end();
    expect((await taken).length).toBe(MANY);
  });

  test("reading frees room for later events", async () => {
    const queue = new EventQueue<Tick>({ maxEvents: SMALL_BOUND, maxWeight: ROOMY });
    queue.push({ seq: 1 });
    queue.push({ seq: 2 });
    const iterator = queue.events();
    expect(await iterator.next()).toEqual({ done: false, value: { seq: 1 } });
    expect(queue.push({ seq: 3 })).toBe("accepted");
    queue.end();
    expect(await iterator.next()).toEqual({ done: false, value: { seq: 2 } });
    expect(await iterator.next()).toEqual({ done: false, value: { seq: 3 } });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });
});
