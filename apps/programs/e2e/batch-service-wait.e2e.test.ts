import { expect, test } from "bun:test";
import type { CheckObjective } from "@seatd/program/reactions";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { programHost } from "../src/composition/_interruptible-host.ts";
import { exchange } from "../src/control/_socket.ts";
import { failed, fixture, plan, printerEndpoint } from "./_batch.ts";
import { ENTRY, type Provider, provider } from "./_preview-provider.ts";
import { waitUntil } from "./_program-session.ts";

/** Two places, and nothing more is handed to it at once. The provider itself refuses a third job. */
const PRINTER = { id: "proofs", revision: "ink2", capacity: 2, queue: 0 };
const LIMIT_MS = 60_000;
const RUN_MS = 25_000;
const AT_WORK = ["queued", "active", "withdrawing"];

interface Host {
  readonly root: string;
  readonly socket: string;
  readonly token: string;
  readonly home: string;
}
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

/** Asks for one job of the service for each subject. The answer comes when the batch has ended. */
function submit(host: Host, service: Provider, id: string, subjects: readonly string[]): Promise<unknown> {
  const objective: CheckObjective = {
    action: "typeset",
    timeoutMs: RUN_MS,
    endpoint: printerEndpoint(host.home, [ENTRY, service.unix], ["typeset"]),
  };
  const slots = subjects.map((subject) => ({ id: `page-${subject}`, subject }));
  const batch = { version: 1, capacity: slots.length, maxActions: slots.length, slots, service: PRINTER };
  const request = { action: "batch", id, plan: plan("preview", objective), objective, batch };
  return exchange(host.socket, { token: host.token, ...request });
}

/** The batch as `seatd show` gives it, once it is stored. */
async function view(host: Host, id: string): Promise<View> {
  return await waitUntil(`batch ${id}`, async () => {
    const shown = await exchange(host.socket, { token: host.token, action: "show", id });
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
  const waits = batches.flatMap(({ slots }) =>
    slots.flatMap(({ subject, waitsFor }) => {
      if (waitsFor === undefined) {
        return [];
      }
      return [{ subject, ahead: waitsFor.ahead }];
    }),
  );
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

function programs(resources: AsyncDisposableStack, root: string): void {
  resources.use(programHost(resources.use(new WorkflowStore(`${root}/workflows.sqlite`)), root, { failed }));
}

/** Two batches that ask the two-place service for six jobs, with the first two at work, as each then shows. */
async function asked(host: Host, service: Provider): Promise<{ wide: View; late: View }> {
  await using first = new AsyncDisposableStack();
  // The program service's end below ends both requests, which is no fault of the batches.
  const requests: Promise<unknown>[] = [];
  first.defer(async () => {
    await Promise.all(requests);
  });
  programs(first, host.root);
  requests.push(Promise.allSettled([submit(host, service, "wide", ["w1", "w2", "w3", "w4"])]));
  await Promise.all([service.arrival("w1"), service.arrival("w2")]);
  requests.push(Promise.allSettled([submit(host, service, "late", ["l1", "l2"])]));
  // The later batch is looked at first: until it is stored, the earlier one has nobody ahead of it.
  const late = await waiting(host, "late", 2);
  return { wide: await waiting(host, "wide", 2), late };
}

test(
  "batches that ask a service for more than its queue are stored whole, wait in turn across a restart, and start each job once",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root, home } = daemon.place;
    const host = { root, home, socket: `${root}/workflows.sock`, token: daemon.token };
    await using service = await provider(home, PRINTER.revision);
    const { wide, late } = await asked(host, service);
    expect(wide.waitsFor).toEqual({ service: "proofs", ahead: 1, slots: 2 });
    // The batch that came later has had no place yet, so its turn is first.
    expect(late.waitsFor).toEqual({ service: "proofs", ahead: 0, slots: 2 });
    const inTurn = due(wide, late);
    expect(inTurn).toEqual(["l1", "w3", "l2", "w4"]);

    // The program service starts again, and nobody asks for either batch.
    programs(resources, root);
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
    expect(came.slice(PRINTER.capacity)).toEqual(inTurn);
    expect([...came].sort()).toEqual([...completed].sort());
    expect(completed).toHaveLength(inTurn.length + PRINTER.capacity);
  },
  LIMIT_MS,
);
