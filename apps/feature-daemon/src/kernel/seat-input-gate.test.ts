import { describe, expect, test } from "bun:test";
import { createSeatInputGate } from "./seat-input-gate.ts";
import { parseSeatName, type SeatName } from "./seat-name.ts";

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name ${raw}`);
  }
  return parsed.value;
}

const TICK_TURNS = 50;

interface OpenRun {
  run(): Promise<string>;
  finish(): void;
}

/** A run that stays open until `finish` is called, and records when it started and ended. */
function openRun(log: string[], label: string): OpenRun {
  let finish: () => void = (): void => undefined;
  const run = (): Promise<string> => {
    log.push(`${label} start`);
    return new Promise<string>((resolve) => {
      finish = (): void => {
        log.push(`${label} end`);
        resolve(label);
      };
    });
  };
  return { run, finish: (): void => finish() };
}

/** Lets every promise already able to run do so: far more turns than any chain in these tests needs. */
async function tick(): Promise<void> {
  for (let turn = 0; turn < TICK_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

describe("seat input gate", () => {
  test("runs for one seat one at a time, in the order they asked", async () => {
    const gate = createSeatInputGate();
    const log: string[] = [];
    const first = openRun(log, "first");
    const second = openRun(log, "second");

    const firstDone = gate.exclusive(seatName("builder-a"), first.run);
    const secondDone = gate.exclusive(seatName("builder-a"), second.run);
    await tick();
    expect(log).toEqual(["first start"]);

    first.finish();
    await firstDone;
    await tick();
    expect(log).toEqual(["first start", "first end", "second start"]);

    second.finish();
    expect(await secondDone).toBe("second");
  });

  test("different seats do not wait for each other", async () => {
    const gate = createSeatInputGate();
    const log: string[] = [];
    const a = openRun(log, "a");
    const b = openRun(log, "b");

    const aDone = gate.exclusive(seatName("builder-a"), a.run);
    const bDone = gate.exclusive(seatName("builder-b"), b.run);
    await tick();
    expect(log).toEqual(["a start", "b start"]);

    a.finish();
    b.finish();
    await Promise.all([aDone, bDone]);
  });

  test("a run that throws passes its error to its caller and does not block the next run", async () => {
    const gate = createSeatInputGate();
    const failing = gate.exclusive(seatName("builder-a"), () => Promise.reject(new Error("seat gone")));
    const next = gate.exclusive(seatName("builder-a"), () => Promise.resolve("ran"));

    await expect(failing).rejects.toThrow("seat gone");
    expect(await next).toBe("ran");
  });

  test("a seat is usable again after its line of runs has emptied", async () => {
    const gate = createSeatInputGate();
    expect(await gate.exclusive(seatName("builder-a"), () => Promise.resolve(1))).toBe(1);
    await tick();
    expect(await gate.exclusive(seatName("builder-a"), () => Promise.resolve(2))).toBe(2);
  });
});

describe("a write in the seat's turn: where it lands", () => {
  test("types at once when nothing holds or waits for the seat", () => {
    const gate = createSeatInputGate();
    const log: string[] = [];

    const landed = gate.typeInTurn(seatName("builder-a"), () => log.push("write"));

    expect(landed.kind).toBe("typed");
    expect(log).toEqual(["write"]);
  });

  test("lands after the turn holding the seat and before the turns asked for after it", async () => {
    const gate = createSeatInputGate();
    const log: string[] = [];
    const holding = openRun(log, "loop");
    const holdingDone = gate.exclusive(seatName("builder-a"), holding.run);
    await tick();

    const landed = gate.typeInTurn(seatName("builder-a"), () => log.push("write"));
    const laterDone = gate.exclusive(seatName("builder-a"), () => {
      log.push("later loop");
      return Promise.resolve();
    });
    await tick();
    expect(landed.kind).toBe("queued");
    expect(log).toEqual(["loop start"]);

    holding.finish();
    await Promise.all([holdingDone, laterDone]);
    expect(log).toEqual(["loop start", "loop end", "write", "later loop"]);
  });

  test("called from inside the turn that holds the seat, it lands after that turn instead of waiting on it", async () => {
    const gate = createSeatInputGate();
    const log: string[] = [];

    await gate.exclusive(seatName("builder-a"), async () => {
      const landed = gate.typeInTurn(seatName("builder-a"), () => log.push("write"));
      log.push(`loop ends with the write ${landed.kind}`);
      await tick();
      log.push("loop end");
    });
    await tick();

    expect(log).toEqual(["loop ends with the write queued", "loop end", "write"]);
  });
});

describe("a write in the seat's turn: other seats and failures", () => {
  test("does not wait for a turn held on another seat", async () => {
    const gate = createSeatInputGate();
    const log: string[] = [];
    const holding = openRun(log, "loop on a");
    const holdingDone = gate.exclusive(seatName("builder-a"), holding.run);
    await tick();

    const landed = gate.typeInTurn(seatName("builder-b"), () => log.push("write to b"));

    expect(landed.kind).toBe("typed");
    expect(log).toEqual(["loop on a start", "write to b"]);
    holding.finish();
    await holdingDone;
  });

  test("a queued write that throws rejects its own promise and does not block the next turn", async () => {
    const gate = createSeatInputGate();
    const holding = openRun([], "loop");
    const holdingDone = gate.exclusive(seatName("builder-a"), holding.run);
    await tick();

    const landed = gate.typeInTurn(seatName("builder-a"), () => {
      throw new Error("terminal closed");
    });
    const next = gate.exclusive(seatName("builder-a"), () => Promise.resolve("ran"));
    holding.finish();
    await holdingDone;

    if (landed.kind !== "queued") {
      throw new Error("the write should have queued behind the held turn");
    }
    await expect(landed.typed).rejects.toThrow("terminal closed");
    expect(await next).toBe("ran");
  });
});
