import { describe, expect, test } from "bun:test";
import { EventQueue } from "./event-queue.ts";

interface Tick {
  readonly seq: number;
}

/** The bounds the small cases below are written against. */
const SMALL_BOUND = 2;
const WEIGHT_BOUND = 10;
const HEAVY = 6;
const LIGHTER = 5;
const MANY = 50;
const ROOMY = 100;

async function takeAll(queue: EventQueue<Tick>): Promise<readonly Tick[]> {
  const taken: Tick[] = [];
  for await (const tick of queue.events()) {
    taken.push(tick);
  }
  return taken;
}

describe("replacement event readers", () => {
  test("a replacement reader finishes the old reader and owns later events", async () => {
    const queue = new EventQueue<Tick>({ maxEvents: ROOMY, maxWeight: ROOMY });
    const first = queue.events();
    const firstRead = first.next();
    const second = queue.events();
    const secondRead = second.next();
    expect(await firstRead).toEqual({ done: true, value: undefined });
    queue.push({ seq: 1 });
    expect(await secondRead).toEqual({ done: false, value: { seq: 1 } });
    const lastRead = second.next();
    queue.end();
    expect(await lastRead).toEqual({ done: true, value: undefined });
  });
});

describe("the event queue", () => {
  test("ending twice drains only the events buffered before the end", async () => {
    const queue = new EventQueue<Tick>({ maxEvents: ROOMY, maxWeight: ROOMY });
    queue.push({ seq: 1 });
    queue.push({ seq: 2 });
    queue.end();
    queue.end();
    queue.push({ seq: 3 });
    expect(await takeAll(queue)).toEqual([{ seq: 1 }, { seq: 2 }]);
  });
});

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
