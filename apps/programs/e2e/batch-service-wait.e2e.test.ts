import { expect, test } from "bun:test";
import type { ProgramJsonObject } from "@seatd/client/program-types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { askedTimes, heldLauncher } from "./_held-launcher.ts";
import { isolated, LIMIT_MS, waitUntil } from "./_program-session.ts";
import { applications, setup } from "./_settlement.ts";

const PER_SLOT = 4;
/** One place, and nothing more is handed to it at once. */
const BENCH = { id: "bench", revision: "1", capacity: 1, queue: 0 };
const AT_WORK = ["queued", "active", "withdrawing"];

interface WaitsFor {
  readonly service: string;
  readonly ahead: number;
}
interface View {
  readonly slots: readonly {
    readonly id: string;
    readonly state: string;
    readonly disposition?: string;
    readonly waitsFor?: WaitsFor;
  }[];
  readonly waitsFor?: WaitsFor & { readonly slots: number };
}

function work(...ids: string[]): ProgramJsonObject {
  const slots = ids.map((id) => ({ id, subject: `sample-${id}` }));
  return { version: 1, capacity: 2, maxActions: slots.length * PER_SLOT, slots, service: BENCH };
}

/** The batch as `seatd show` gives it, once it is stored. */
async function view(daemon: PlainDaemon, id: string): Promise<View> {
  return await waitUntil(`batch ${id}`, async () => {
    const shown = await Promise.allSettled([daemon.host.programs.show({ id })]);
    if (shown[0].status === "fulfilled") {
      return JSON.parse(JSON.stringify(shown[0].value));
    }
  });
}

/** The batch once `count` of its slots wait for the service. */
async function waiting(daemon: PlainDaemon, id: string, count: number): Promise<View> {
  return await waitUntil(`${count} slots of ${id} to wait`, async () => {
    const shown = await view(daemon, id);
    if (shown.waitsFor?.slots === count) {
      return shown;
    }
  });
}

/** Each waiting slot with how many are ahead of it, as `b: 1`. */
function aheadOf({ slots }: View): string[] {
  return slots.flatMap((slot) => {
    if (slot.waitsFor === undefined) {
      return [];
    }
    return [`${slot.id}: ${slot.waitsFor.ahead}`];
  });
}

/** The batch once none of its slots waits or works. If that never comes, the error says where each slot stood. */
async function ended(daemon: PlainDaemon, id: string): Promise<View> {
  const seen: { last?: View } = {};
  try {
    return await waitUntil(`batch ${id} to end`, async () => {
      seen.last = await view(daemon, id);
      if (!seen.last.slots.some((slot) => AT_WORK.includes(slot.state))) {
        return seen.last;
      }
    });
  } catch (error) {
    throw new Error(`Batch ${id} did not end: ${JSON.stringify({ ...seen.last, events: undefined })}`, {
      cause: error,
    });
  }
}

test(
  "batches that ask a service for more than its queue are stored whole, wait in turn across a restart, and start each tool once",
  async () => {
    await using resources = new AsyncDisposableStack();
    // The first slot takes the only place and its launch is held before anything of it starts.
    const launcher = await heldLauncher(resources);
    const session = await isolated(resources, { [SEATD_VARIABLE.managedLauncher.current]: launcher.path });
    const { home } = session.daemon.place;
    const plan = JSON.parse(JSON.stringify(setup(home, "none")));
    const { programs } = session.daemon.host;
    // The restart below ends both requests, which is no fault of the batches.
    const asked = [Promise.allSettled([programs.batch({ id: "wide", plan, batch: work("a", "b", "c") })])];
    await askedTimes(launcher, 1);
    asked.push(Promise.allSettled([programs.batch({ id: "late", plan, batch: work("x", "y") })]));

    // The batch that came later has had no place yet, so its turn is first.
    const wide = await waiting(session.daemon, "wide", 2);
    const late = await waiting(session.daemon, "late", 2);
    expect(wide.waitsFor).toEqual({ service: "bench", ahead: 1, slots: 2 });
    expect(late.waitsFor).toEqual({ service: "bench", ahead: 0, slots: 2 });
    expect(aheadOf(wide)).toEqual(["b: 1", "c: 3"]);
    expect(aheadOf(late)).toEqual(["x: 0", "y: 2"]);

    const daemon = await session.restart();
    await Promise.all(asked);
    expect(aheadOf(await waiting(daemon, "wide", 2))).toEqual(aheadOf(wide));
    expect(aheadOf(await waiting(daemon, "late", 2))).toEqual(aheadOf(late));
    expect(await launcher.started()).toBe(0);

    launcher.release();
    for (const id of ["wide", "late"]) {
      const { slots, waitsFor } = await ended(daemon, id);
      expect(slots.map(({ state, disposition }) => `${state} ${disposition}`)).toEqual(
        slots.map(() => "settled success"),
      );
      expect(waitsFor).toBeUndefined();
    }
    // Five slots, five tools: none was lost and none started twice.
    const all = wide.slots.length + late.slots.length;
    expect(await launcher.started()).toBe(all);
    expect(await applications(home, "measure")).toHaveLength(all);
  },
  LIMIT_MS,
);
