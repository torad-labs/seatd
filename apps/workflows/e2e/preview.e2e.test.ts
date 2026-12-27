import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type CheckObjective, compileReactions } from "@seatd/workflow/reactions";
import { bootTransportDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { isAlive } from "../../feature-daemon/e2e/_real-daemon.ts";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { programHost } from "../src/composition/_interruptible-host.ts";
import { watchEndpoint } from "../src/composition/platform.ts";
import { client } from "../src/control/client.adapter.ts";
import { exchangeDedicated as exchange } from "../src/control/socket.adapter.ts";
import { PEER } from "./_endpoint-peer.ts";
import { ENTRY, type Job, type Provider, provider } from "./_preview-provider.ts";

const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const SERVICE = { id: "proofs", revision: "ink2", capacity: 2, queue: 4 };
const LIMIT_MS = 60_000;

interface Host {
  readonly root: string;
  readonly home: string;
  readonly socket: string;
  readonly token: string;
}

interface Slot {
  readonly id: string;
  readonly subject: string;
  readonly run: string;
  readonly state: string;
  readonly ticket: { id: string; client: string; provider: string; revision: string };
}

function template(cwd: string, unix: string): CheckObjective {
  return {
    action: "typeset",
    timeoutMs: 25_000,
    endpoint: {
      template: {
        id: "printer",
        workspace: "shared",
        cwd,
        argv: [process.execPath, ENTRY, unix],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER] }),
      },
      catalog: { adapter: "printer", revision: "1" },
      actions: ["typeset"],
      cleanupMs: 5000,
    },
  };
}

function submit(host: Host, service: Provider, id: string): Promise<unknown> {
  const objective = template(host.home, service.unix);
  const plan = compileReactions(
    "preview",
    [
      { id: "print", when: "program.started", intent: "typeset" },
      { id: "accept", when: "check.passed", intent: "success" },
      { id: "reject", when: "check.failed", intent: "failure" },
      { id: "resolve", when: "check.unknown", intent: "uncertain" },
      { id: "timeout", when: "check.expired", intent: "expired" },
    ],
    { objective },
  );
  const slots = [{ id: "cover", subject: id }];
  const batch = { version: 1, capacity: 1, maxActions: 1, slots, service: SERVICE };
  return exchange(host.socket, { token: host.token, action: "batch", id, plan, objective, batch });
}

function cancelPreview(host: Host, id: string): Promise<unknown> {
  return exchange(host.socket, { token: host.token, action: "cancel", id });
}

function show(host: Host, id: string): Promise<unknown> {
  return exchange(host.socket, { token: host.token, action: "show", id });
}

async function observed(host: Host, id: string): Promise<Slot> {
  const response = await show(host, id);
  const { reply }: { reply: { id: string; slots: [Slot] } } = JSON.parse(JSON.stringify(response));
  if (reply.id !== id) {
    throw new Error(`Unexpected batch: ${reply.id}`);
  }
  return reply.slots[0];
}

// The batch call returns only after settlement. Observe its commit while both workers are held.
async function admission(host: Host, store: WorkflowStore): Promise<Slot> {
  const batches = new Batches(store);
  const ready = Promise.withResolvers<void>();
  function changed(error?: unknown): void {
    if (error !== undefined) {
      ready.reject(error);
    } else if (batches.read("iris")) {
      ready.resolve();
    }
  }
  const stop = watchEndpoint(`${host.root}/workflows.sqlite-wal`, changed);
  try {
    changed();
    await ready.promise;
    return await observed(host, "iris");
  } finally {
    stop();
  }
}

interface Preview {
  job: Job;
  slot: Slot;
  result: Promise<unknown>;
}

async function start(host: Host, service: Provider, id: string): Promise<Preview> {
  const result = submit(host, service, id);
  const job = await service.arrival(id);
  const slot = await observed(host, id);
  return { job, slot, result };
}

function success({ subject, run, ticket }: Slot): Record<string, unknown> {
  const result = { run, ticket, state: "settled", disposition: "success" };
  return { ok: true, reply: { id: subject, slots: [result] } };
}

function failed(error: unknown): never {
  throw error;
}

async function setup(resources: AsyncDisposableStack): Promise<Host> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const daemon = await bootTransportDaemon(place, {
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
  });
  resources.defer(() => daemon.close());
  const { root, home } = place;
  await client(["init", "--program-root", root]);
  return { root, home, socket: `${root}/workflows.sock`, token: daemon.token };
}

interface Printer {
  service: Provider;
  store: WorkflowStore;
}

async function connect(host: Host, resources: AsyncDisposableStack, revision: string): Promise<Printer> {
  const printer = {
    store: resources.use(new WorkflowStore(`${host.root}/workflows.sqlite`)),
    service: resources.use(await provider(host.home, revision)),
  };
  resources.use(programHost(printer.store, host.root, { failed }));
  return printer;
}

function snapshot(host: Host): Promise<unknown[]> {
  return Promise.all(["fern", "rose", "iris"].map((id) => show(host, id)));
}

interface Queue {
  fern: Preview;
  rose: Preview;
  third: Promise<Preview>;
  queued: Slot;
}

async function fill(host: Host, { service, store }: Printer): Promise<Queue> {
  const fern = await start(host, service, "fern");
  const rose = await start(host, service, "rose");
  const third = start(host, service, "iris");
  const queued = await admission(host, store);
  return { fern, rose, third, queued };
}

interface Restart {
  restored: unknown[];
  lotus: Preview;
  pid: number;
  ledger: Awaited<ReturnType<Provider["ledger"]>>;
}

// A new provider process reports an older revision despite the unchanged service name.
async function restart(host: Host): Promise<Restart> {
  await using resources = new AsyncDisposableStack();
  const { service: stale } = await connect(host, resources, "ink1");
  const restored = await snapshot(host);
  const lotus = await start(host, stale, "lotus");
  await stale.finish("lotus");
  await lotus.result;
  return { restored, lotus, pid: stale.pid, ledger: await stale.ledger() };
}

test(
  "stopping one preview admits the next without retiring the shared printer or its other client",
  async () => {
    await using resources = new AsyncDisposableStack();
    const host = await setup(resources);
    let original: unknown[];
    const previews: Preview[] = [];
    {
      await using live = new AsyncDisposableStack();
      const printer = await connect(host, live, SERVICE.revision);
      const { service } = printer;
      const { fern, rose, third, queued } = await fill(host, printer);
      expect(queued).toMatchObject({ id: "cover", subject: "iris", state: "queued" });
      expect(await service.ledger()).toMatchObject({
        active: ["fern", "rose"],
        arrivals: [fern.job, rose.job],
      });
      expect(await cancelPreview(host, "fern")).toMatchObject({ ok: true });
      expect(await fern.result).toMatchObject({ ok: true, reply: { slots: [{ state: "cancelled" }] } });
      const iris = await third;
      previews.push(fern, rose, iris);
      expect(iris.slot.run).toBe(queued.run);
      expect(previews.map(({ job }) => isAlive(job.pid))).toEqual([false, true, true]);
      expect(await service.ledger()).toMatchObject({
        pid: service.pid,
        active: ["rose", "iris"],
        withdrawn: ["fern"],
        completed: [],
      });
      await service.finish("rose");
      expect(await rose.result).toMatchObject(success(rose.slot));
      await service.finish("iris");
      expect(await iris.result).toMatchObject(success(iris.slot));
      const arrivals = previews.map(({ job }) => job);
      expect(arrivals.some((job) => isAlive(job.pid))).toBe(false);
      expect(await service.ledger()).toEqual({
        pid: service.pid,
        arrivals,
        active: [],
        withdrawn: ["fern"],
        completed: ["rose", "iris"],
      });
      original = await snapshot(host);
    }
    const { restored, lotus, ledger, pid: restarted } = await restart(host);
    expect(restored).toEqual(original);
    expect(await lotus.result).toMatchObject({ ok: true, reply: { slots: [{ state: "quarantined" }] } });
    expect(ledger).toMatchObject({ pid: restarted, completed: ["lotus"] });
    previews.push(lotus);
    for (const { job, slot } of previews) {
      expect(slot).toMatchObject({ id: "cover", subject: job.subject, state: "active" });
      expect(slot.ticket).toMatchObject({ provider: SERVICE.id, revision: SERVICE.revision });
      expect(slot.ticket.id.length).toBeGreaterThan(0);
      expect(slot.ticket.client.length).toBeGreaterThan(0);
      expect(job.request).toMatchObject({ run: slot.run, ticket: slot.ticket });
    }
    expect(new Set(previews.map(({ slot }) => slot.run)).size).toBe(previews.length);
    expect(new Set(previews.map(({ slot }) => slot.ticket.id)).size).toBe(previews.length);
    expect(new Set(previews.map(({ slot }) => slot.ticket.client)).size).toBe(previews.length);
  },
  LIMIT_MS,
);
