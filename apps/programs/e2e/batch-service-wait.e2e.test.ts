import { expect, test } from "bun:test";
import { writer } from "./_batch.ts";
import { type Host, LIMIT_MS, SERVICE, setup, show, submit } from "./_preview.ts";
import { type Provider, provider } from "./_preview-provider.ts";
import { waitUntil } from "./_program-session.ts";

const AT_WORK = ["queued", "active", "withdrawing"];

interface WaitsFor {
  readonly service: string;
  readonly ahead: number;
}
interface View {
  readonly slots: readonly {
    readonly subject: string;
    readonly state: string;
    readonly disposition?: string;
    readonly waitsFor?: WaitsFor;
  }[];
  readonly waitsFor?: WaitsFor & { readonly slots: number };
}

/** The batch as `seatd show` gives it, once it is stored. */
async function view(host: Host, id: string): Promise<View> {
  return await waitUntil(`batch ${id}`, async () => {
    const shown = await show(host, id);
    const answer: { reply?: View } = JSON.parse(JSON.stringify(shown));
    return answer.reply;
  });
}

/** The batch once `count` of its slots wait for the service. */
async function waiting(host: Host, id: string, count: number): Promise<View> {
  return await waitUntil(`${count} slots of ${id} to wait`, async () => {
    const shown = await view(host, id);
    if (shown.waitsFor?.slots === count) {
      return shown;
    }
  });
}

/** The waiting slots of the batches in the order they are due a place, by what each says is ahead of it. */
function due(...batches: View[]): string[] {
  const waits = batches
    .flatMap(({ slots }) => slots)
    .flatMap(({ subject, waitsFor }) => {
      if (waitsFor === undefined) {
        return [];
      }
      return [{ subject, ahead: waitsFor.ahead }];
    });
  waits.sort((one, other) => one.ahead - other.ahead);
  return waits.map(({ subject }) => subject);
}

/** How each slot of the batch ended, once none of them waits or works. */
async function ended(host: Host, id: string): Promise<string[]> {
  return await waitUntil(`batch ${id} to end`, async () => {
    const { slots } = await view(host, id);
    if (!slots.some((slot) => AT_WORK.includes(slot.state))) {
      return slots.map(({ subject, state, disposition }) => `${subject} ${state} ${disposition}`);
    }
  });
}

/** Two batches that ask the two-place service for six jobs, with the first two at work, as each then shows. */
async function asked(host: Host, service: Provider): Promise<{ wide: View; late: View }> {
  await using first = new AsyncDisposableStack();
  // The program service's end below ends both requests, which is no fault of the batches.
  const requests: Promise<unknown>[] = [];
  first.defer(async () => {
    await Promise.all(requests);
  });
  first.use(writer(host.root));
  const send = (id: string, subjects: string[]): void => {
    const slots = subjects.map((subject) => ({ id: `page-${subject}`, subject }));
    requests.push(Promise.allSettled([submit(host, service, { id, slots, queue: 0 })]));
  };
  send("wide", ["w1", "w2", "w3", "w4"]);
  await Promise.all([service.arrival("w1"), service.arrival("w2")]);
  send("late", ["l1", "l2"]);
  // The later batch is looked at first: until it is stored, the earlier one has nobody ahead of it.
  const late = await waiting(host, "late", 2);
  return { wide: await waiting(host, "wide", 2), late };
}

test(
  "batches that ask a service for more than its queue are stored whole, wait in turn across a restart, and start each job once",
  async () => {
    await using resources = new AsyncDisposableStack();
    const host = await setup(resources);
    await using service = await provider(host.home, SERVICE.revision);
    const { wide, late } = await asked(host, service);
    expect(wide.waitsFor).toEqual({ service: "proofs", ahead: 1, slots: 2 });
    // The batch that came later has had no place yet, so its turn is first.
    expect(late.waitsFor).toEqual({ service: "proofs", ahead: 0, slots: 2 });
    const inTurn = due(wide, late);
    expect(inTurn).toEqual(["l1", "w3", "l2", "w4"]);

    // The program service starts again, and nobody asks for either batch.
    resources.use(writer(host.root));
    expect(due(await waiting(host, "wide", 2), await waiting(host, "late", 2))).toEqual(inTurn);
    const working = ["w1", "w2"];
    for (const next of inTurn) {
      await service.finish(working.shift() ?? "");
      await service.arrival(next);
      working.push(next);
    }
    await Promise.all(working.map((subject) => service.finish(subject)));

    const well = (jobs: string[]): string[] => jobs.map((job) => `${job} settled success`);
    expect(await ended(host, "wide")).toEqual(well(["w1", "w2", "w3", "w4"]));
    expect(await ended(host, "late")).toEqual(well(["l1", "l2"]));
    // Six jobs came to the service, each once, and those that waited came in the order they were told.
    const { arrivals, completed } = await service.ledger();
    const came = arrivals.map(({ subject }) => subject);
    expect(came.slice(SERVICE.capacity)).toEqual(inTurn);
    expect([...came].sort()).toEqual([...completed].sort());
    expect(completed).toHaveLength(inTurn.length + SERVICE.capacity);
  },
  LIMIT_MS,
);
