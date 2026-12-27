import { expect, test } from "bun:test";
import { createSeatInputGate } from "./seat-input-gate.ts";
import { parseSeatName, type SeatName } from "./seat-name.ts";

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name ${raw}`);
  }
  return parsed.value;
}

const firstSeat = seatName("builder-a");
const otherSeat = seatName("builder-b");

test("a busy seat queues every writer in order while another seat drains and accepts immediate input", async () => {
  const gate = createSeatInputGate();
  const log: string[] = [];
  const release = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const first = gate.exclusive(firstSeat, () => {
    log.push("held");
    started.resolve();
    return release.promise;
  });
  await started.promise;
  const queued = gate.typeInTurn(firstSeat, () => log.push("queued"));
  const later = gate.exclusive(firstSeat, () => {
    log.push("next");
    return Promise.resolve("second");
  });
  expect(queued.kind).toBe("queued");
  const other = gate.typeInTurn(otherSeat, () => log.push("other write"));
  expect(other.kind).toBe("typed");
  expect(log).toEqual(["held", "other write"]);
  await gate.exclusive(otherSeat, () => {
    log.push("other turn");
    return Promise.resolve();
  });
  expect(log).toEqual(["held", "other write", "other turn"]);
  release.resolve("first");
  expect(await Promise.all([first, later])).toEqual(["first", "second"]);
  expect(log).toEqual(["held", "other write", "other turn", "queued", "next"]);
  expect(gate.typeInTurn(firstSeat, () => log.push("free")).kind).toBe("typed");
  expect(log.at(-1)).toBe("free");
});

test("a write requested from its own turn lands after it and cannot deadlock the writer", async () => {
  const gate = createSeatInputGate();
  const log: string[] = [];
  const queued = await gate.exclusive(firstSeat, async () => {
    const write = gate.typeInTurn(firstSeat, () => log.push("write"));
    await Promise.resolve();
    log.push("returned");
    return write;
  });
  if (queued.kind !== "queued") {
    throw new Error("the inner write bypassed its turn");
  }
  await queued.typed;
  expect(log).toEqual(["returned", "write"]);
});

test("each failed turn rejects its own writer without poisoning later turns or the next queue", async () => {
  const gate = createSeatInputGate();
  const failing = gate.exclusive(firstSeat, () => Promise.reject(new Error("seat gone")));
  const write = gate.typeInTurn(firstSeat, () => {
    throw new Error("terminal closed");
  });
  if (write.kind !== "queued") {
    throw new Error("the write bypassed its pending predecessor");
  }
  const next = gate.exclusive(firstSeat, () => Promise.resolve("ran"));
  const failures = await Promise.allSettled([failing, write.typed]);
  expect(failures).toMatchObject([
    { status: "rejected", reason: { message: "seat gone" } },
    { status: "rejected", reason: { message: "terminal closed" } },
  ]);
  expect(await next).toBe("ran");
  expect(await gate.exclusive(firstSeat, () => Promise.resolve("fresh"))).toBe("fresh");
});
