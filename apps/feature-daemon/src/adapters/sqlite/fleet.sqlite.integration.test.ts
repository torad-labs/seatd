import { expect, test } from "bun:test";
import { runObserverContract } from "../../extensions/fleet/fleet-observer.contract.ts";
import { runTaskStoreContract } from "../../extensions/fleet/task-store.contract.ts";
import { openFleetStore } from "./fleet.sqlite.ts";

function newPath(): string {
  return `/tmp/seatd-fleet-${crypto.randomUUID()}.db`;
}

test("constructing and disposing an unused fleet store creates no file", async () => {
  const path = newPath();
  {
    using _store = openFleetStore(path);
    expect(await Bun.file(path).exists()).toBe(false);
  }
  expect(await Bun.file(path).exists()).toBe(false);
});

test("the newest 64 intervention observations survive reopen in arrival order even with tied clocks", async () => {
  const path = newPath();
  const limit = 64;
  const entry = { at: 1, seat: "test", id: "seat_1", kind: "changed", approvals: 0 } as const;
  try {
    {
      using store = openFleetStore(path);
      for (let questions = 1; questions <= limit + 1; questions += 1) {
        store.recordIntervention({ ...entry, questions });
      }
    }
    using reopened = openFleetStore(path);
    const history = reopened.interventions();
    expect(history).toHaveLength(limit);
    expect(history[0]).toEqual({ ...entry, questions: 2 });
    expect(history.at(-1)).toEqual({ ...entry, questions: limit + 1 });
  } finally {
    await Bun.file(path).delete();
  }
});

runObserverContract(() => openFleetStore(":memory:"));

runTaskStoreContract(
  () => openFleetStore(":memory:"),
  async (run) => {
    const path = newPath();
    try {
      run(() => openFleetStore(path));
    } finally {
      await Bun.file(path).delete();
    }
  },
);
