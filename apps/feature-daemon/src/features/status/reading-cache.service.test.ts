import { expect, test } from "bun:test";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createReadingCache } from "./reading-cache.service.ts";

/** A seat whose reads finish when the test says so, counting how many were started. */
function seatReads(): {
  started: number;
  finish(value: string): void;
  read(): Promise<string>;
} {
  const waiting: ((value: string) => void)[] = [];
  const reads = {
    started: 0,
    finish: (value: string): void => {
      waiting.shift()?.(value);
    },
    read: (): Promise<string> => {
      reads.started += 1;
      return new Promise<string>((resolve) => waiting.push(resolve));
    },
  };
  return reads;
}

/** Enough turns of the microtask queue for a finished read to reach every call waiting on it. */
const SETTLE_TURNS = 5;

async function settled(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

function background(pending: Promise<unknown>): void {
  void pending.catch((error: unknown) => {
    reportError(error);
  });
}

const TIMES = { freshMs: 1000, waitMs: 1500, expireMs: 10_000 };
/** Ages a reading is asked back at: still fresh, a little older, and far older, but not expired. */
const FRESH_AGE_MS = 900;
const STALE_AGE_MS = 2000;
const OLD_AGE_MS = 5000;

test("a call with no reading waits for the one being taken and answers it", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  const answer = cache.read("one", { version: "1", read: reads.read });
  reads.finish("working");
  expect(await answer).toBe("working");
});

test("a fresh reading is answered again without reading the seat", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  const first = cache.read("one", { version: "1", read: reads.read });
  reads.finish("idle");
  await first;
  clock.advance(FRESH_AGE_MS);
  expect(await cache.read("one", { version: "1", read: reads.read })).toBe("idle");
  expect(reads.started).toBe(1);
});

test("a reading a little older is answered at once while a new one is taken, which the next call answers", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  const first = cache.read("one", { version: "1", read: reads.read });
  reads.finish("idle");
  await first;
  clock.advance(STALE_AGE_MS);
  expect(await cache.read("one", { version: "1", read: reads.read })).toBe("idle");
  expect(reads.started).toBe(1 + 1);
  reads.finish("working");
  await settled();
  expect(await cache.read("one", { version: "1", read: reads.read })).toBe("working");
});

test("a list never waits on a seat it has a reading of, however old, even on a new one a call for now has begun", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  const first = cache.read("slow", { version: "1", read: reads.read });
  reads.finish("idle");
  await first;
  clock.advance(OLD_AGE_MS);
  background(cache.read("slow", { version: "1", isNow: true, read: reads.read }));
  let answered: string | undefined;
  background(
    cache.read("slow", { version: "1", read: reads.read }).then((value) => {
      answered = value;
    }),
  );
  await settled();
  expect(answered).toBe("idle");
  expect(reads.started).toBe(1 + 1);
});

test("calls while a reading is being taken share it: the seat is read once at a time", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  const answers = ["list", "status", "history"].map(() =>
    cache.read("one", { version: "1", read: reads.read }),
  );
  reads.finish("working");
  expect(await Promise.all(answers)).toEqual(["working", "working", "working"]);
  expect(reads.started).toBe(1);
});

test("a seat whose read never finishes is answered with none once the wait runs out", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  let answered: string | undefined | null = null;
  background(
    cache.read("stuck", { version: "1", read: reads.read }).then((value) => {
      answered = value;
    }),
  );
  clock.advance(TIMES.waitMs - 1);
  await settled();
  expect(answered).toBeNull();
  clock.advance(1);
  await settled();
  expect(answered).toBeUndefined();
});

test("a later call waits only what is left of the wait since the read was started", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  background(cache.read("stuck", { version: "1", read: reads.read }));
  clock.advance(TIMES.waitMs + 1);
  await settled();
  expect(await cache.read("stuck", { version: "1", read: reads.read })).toBeUndefined();
  expect(reads.started).toBe(1);
});

test("a list answers a far older reading at once while a new one is taken, and none once it expires", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  const first = cache.read("one", { version: "1", read: reads.read });
  reads.finish("idle");
  await first;
  clock.advance(OLD_AGE_MS);
  expect(await cache.read("one", { version: "1", read: reads.read })).toBe("idle");
  expect(reads.started).toBe(1 + 1);
  clock.advance(TIMES.expireMs - OLD_AGE_MS);
  let expired: string | undefined = "not answered";
  background(
    cache.read("one", { version: "1", read: reads.read }).then((value) => {
      expired = value;
    }),
  );
  await settled();
  expect(expired).toBeUndefined();
});

test("a reading of another version is never answered", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  const first = cache.read("one", { version: "pid 1", read: reads.read });
  reads.finish("working");
  await first;
  const next = cache.read("one", { version: "pid 2", read: reads.read });
  reads.finish("idle");
  expect(await next).toBe("idle");
  expect(reads.started).toBe(1 + 1);
});

test("a read that fails keeps nothing, and the call answers none", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const failing = (): Promise<string> => Promise.reject(new Error("unreadable"));
  expect(await cache.read("one", { version: "1", read: failing })).toBeUndefined();
  const reads = seatReads();
  const next = cache.read("one", { version: "1", read: reads.read });
  reads.finish("idle");
  expect(await next).toBe("idle");
});

test("a call for now reads the seat even while a fresh reading is kept, and answers the new one", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  const first = cache.read("one", { version: "1", read: reads.read });
  reads.finish("idle");
  await first;
  const now = cache.read("one", { version: "1", isNow: true, read: reads.read });
  reads.finish("working");
  expect(await now).toBe("working");
  expect(await cache.read("one", { version: "1", read: reads.read })).toBe("working");
});

test("a call for now answers the kept reading when the new one is late", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const reads = seatReads();
  const first = cache.read("one", { version: "1", read: reads.read });
  reads.finish("idle");
  await first;
  const now = cache.read("one", { version: "1", isNow: true, read: reads.read });
  clock.advance(TIMES.waitMs);
  expect(await now).toBe("idle");
});
