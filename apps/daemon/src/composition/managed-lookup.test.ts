import { expect, test } from "bun:test";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { openFleetStore } from "#adapters/sqlite/fleet.sqlite.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { Registration } from "../extensions/fleet/managed.port.ts";
import { lookup } from "../extensions/fleet/managed-queries.service.ts";
import { createSeatWorld, spawnRequest } from "./_seat-world.ts";

interface LookupHarness extends Disposable {
  callLookup(id: string): ReturnType<typeof lookup>;
  setEnded(isEndedNext: boolean): void;
  setHistory(receipt: ActionReceipt | null): void;
}

function serviceRecord(seat: ReturnType<typeof seatNamed>, episode: string): Registration {
  return {
    request: {
      op: "launch",
      launchKey: "svc-key",
      session: "service:cap:svc",
      seat,
      template: { id: "svc", workspace: "shared", cwd: "/tmp", argv: ["svc"], adapter: "seatd:jsonl" },
    },
    owner: { kind: "host" },
    seat,
    source: "source-svc",
    receipt: {
      launchKey: "svc-key",
      session: "service:cap:svc",
      seat,
      source: "source-svc",
      episode,
      directory: "/tmp",
      cwd: "/tmp",
      declaration: "svc",
      status: "ready",
      child: 1,
      generation: 1,
    },
  };
}

async function createLookupHarness(): Promise<LookupHarness> {
  const world = createSeatWorld();
  const seat = seatNamed("svc-seat");
  const spawned = await world.seats.spawn(spawnRequest(seat));
  const run = world.seats.liveRun(seat);
  if (!(spawned.ok && run !== undefined)) {
    throw new Error("failed to spawn test seat");
  }
  const store = openFleetStore(":memory:", () => undefined);
  const record = serviceRecord(seat, formatSeatId(run));
  store.saveLaunch(record);

  let isEnded = false;
  let storedHistory: ActionReceipt | null = null;
  const deps = {
    features: { seats: world.seats },
    episodes: world.episodes,
    io: {
      hasJournal: (): boolean => true,
      registration: (): { child: number; generation: number; isReady: boolean; hasEnded: boolean } => ({
        child: 1,
        generation: 1,
        isReady: !isEnded,
        hasEnded: isEnded,
      }),
      lastWords: (): string => "exited",
      launchers: { get: (): undefined => undefined, put: (): void => undefined },
      bootId: (): string => "boot-1",
      program: (): undefined => undefined,
      facts: createProcessFactsMemory(),
      exchange: (): Promise<ActionReceipt | null> =>
        Promise.reject(new Error("managed action outcome unknown")),
      history: (): ActionReceipt | null => storedHistory,
      logger: world.logger,
    },
  };

  return {
    callLookup(id: string): ReturnType<typeof lookup> {
      return lookup({ deps, store }, record, id);
    },
    setEnded(isEndedNext: boolean): void {
      isEnded = isEndedNext;
    },
    setHistory(receipt: ActionReceipt | null): void {
      storedHistory = receipt;
    },
    [Symbol.dispose](): void {
      store[Symbol.dispose]();
    },
  };
}

test("lookup falls back to durable history when actions.sock closes as the launcher exits", async () => {
  using harness = await createLookupHarness();
  const committed: ActionReceipt = {
    id: "act-1",
    sender: "svc-seat",
    generation: 1,
    seq: 2,
    outcome: "applied",
  };
  harness.setEnded(true);
  harness.setHistory(committed);
  expect(await harness.callLookup("act-1")).toMatchObject({ ok: true, value: { receipt: committed } });

  harness.setHistory(null);
  expect(await harness.callLookup("act-2")).toEqual({ ok: true, value: { receipt: null } });
});

test("lookup rethrows exchange failure when the launcher is still ready", async () => {
  using harness = await createLookupHarness();
  harness.setEnded(false);
  await expect(harness.callLookup("act-1")).rejects.toThrow("managed action outcome unknown");
});
