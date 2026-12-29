import { expect, test } from "bun:test";
import { readFleetReply } from "@seatd/protocol/fleet";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { command } from "../src/run/managed.adapter.ts";
import type { Cut } from "../src/run/reactions.policy.ts";
import {
  type Batch,
  completed,
  fixture,
  type Item,
  recorded,
  result,
  send,
  submission,
  TIMEOUT_MS,
  writer,
} from "./_batch.ts";
import { type Application, applied, ledger, peak } from "./_batch-peer.ts";

const SLOTS = 6;
const CAPACITY = 2;
const WITH_QUEUE: number = CAPACITY + 1;
const WORK = ["copper", "silver"].flatMap((metal) =>
  Array.from({ length: SLOTS }, (_, index) => ({
    id: `sheet-${metal}-${index}`,
    subject: `${metal}-${index}`,
  })),
);
const SAMPLE = { id: "cover", subject: "cover page" };

interface Refill {
  readonly batch: Batch;
  readonly view: Batch;
  readonly rows: readonly Application[];
}

async function refill(daemon: PlainDaemon): Promise<Refill> {
  const { home, root } = daemon.place;
  using _writer = writer(root);
  const pending = send(daemon, submission(home, "loss", WORK));
  await applied(home, CAPACITY);
  await Bun.write(`${home}/start`, "ready");
  const rows = await applied(home, WITH_QUEUE);
  const view = result(await send(daemon, { action: "show" }));
  await Bun.write(`${home}/release`, "ready");
  return { batch: result(await pending), view, rows };
}

test(
  "two slots grade twelve distinct losses and refill while the first application is held",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home, root } = daemon.place;
    const { batch, view, rows } = await refill(daemon);
    expect(rows.map(({ subject }) => subject)).toContain("copper-0");
    expect(view.slots.find(({ subject }) => subject === "copper-0")?.state).toBe("active");
    const all = await ledger(home);
    expect(await peak(home, all)).toBe(CAPACITY);
    expect(batch.slots).toHaveLength(WORK.length);
    expect(all).toHaveLength(WORK.length);
    expect(new Set(all.map(({ receipt }) => receipt.application)).size).toBe(WORK.length);
    expect(new Set(batch.slots.map(({ run }) => run)).size).toBe(WORK.length);
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const journal = new ReactionStore(store);
    for (const slot of WORK) {
      const head = batch.slots.find(({ id }) => id === slot.id);
      if (!head) {
        throw new Error(`Missing graded slot: ${slot.id}`);
      }
      expect(head).toMatchObject({ ...slot, state: "settled", disposition: "failure" });
      const matches = all.filter(({ subject }) => subject === slot.subject);
      const request = { run: head.run };
      expect(matches).toMatchObject([{ receipt: { request, outcome: "check.failed" } }]);
      expect(journal.read(head.run).cut.receipt).toEqual(matches[0]?.receipt);
    }
  },
  TIMEOUT_MS,
);

test(
  "a duplicate slotId invalidates the entire batch before any native application",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home, root } = daemon.place;
    using _writer = writer(root);
    const duplicate = submission(home, "loss", [SAMPLE, SAMPLE]);
    expect(await send(daemon, duplicate)).toMatchObject({
      ok: false,
      message: expect.stringContaining("Duplicate"),
    });
    expect(await ledger(home)).toEqual([]);
  },
  TIMEOUT_MS,
);

interface Suspension {
  readonly key: string;
  readonly source: string;
  readonly cut: Cut;
}

function suspended(root: string, row: Application): Suspension {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const { request } = row.receipt;
  const endpoint = new Endpoints(store).read(request.run);
  if (!endpoint?.live) {
    throw new Error("No original endpoint for the applied request");
  }
  const { cut } = new ReactionStore(store).read(request.run);
  return { key: endpoint.key, source: endpoint.live.source, cut };
}

interface Interruption {
  readonly row: Application;
  readonly reply: unknown;
  readonly cut: Cut;
  readonly source: string;
  readonly launchSource: string | undefined;
}

async function interrupt(
  daemon: PlainDaemon,
  mode: "interrupt" | "missing" | "conflict",
): Promise<Interruption> {
  const { home, root } = daemon.place;
  let pending: Promise<unknown>;
  let rows: Application[];
  {
    using _writer = writer(root);
    pending = send(daemon, submission(home, mode, [SAMPLE])).catch((error: unknown) => error);
    rows = await applied(home, 1);
  }
  const reply = await pending;
  const [row] = rows;
  if (!row) {
    throw new Error("Missing native application");
  }
  const { key, source, cut } = suspended(root, row);
  const launch = await command(root, { op: "inspect", launchKey: key });
  await Bun.write(`${home}/release`, "ready");
  if (mode === "conflict") {
    await recorded(launch.directory);
  }
  return { row, reply, cut, source, launchSource: launch.source };
}

test(
  "writer loss after application recovers the exact original proof once",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home, root } = daemon.place;
    const { row, reply, cut, source, launchSource } = await interrupt(daemon, "interrupt");
    expect(reply).toBeInstanceOf(Error);
    expect(cut).toMatchObject({ phase: "sent", request: row.receipt.request });
    expect(launchSource).toBe(source);
    const { run } = row.receipt.request;
    {
      using _writer = writer(root);
      expect((await completed(daemon)).slots).toEqual([
        expect.objectContaining({ ...SAMPLE, run, state: "settled", disposition: "failure" }),
      ]);
    }
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const { entries } = new ReactionStore(store).history(run);
    expect(
      entries.filter((entry) => entry.input.kind === "reduce" && entry.cut.phase === "closed"),
    ).toMatchObject([{ cut: { receipt: row.receipt, disposition: "failure" } }]);
    expect(entries.at(-1)?.input).toEqual({ kind: "settleCleanup", result: "proven" });
    expect(await ledger(home)).toEqual([row]);
  },
  TIMEOUT_MS,
);

test(
  "a missing application proof remains uncertain without a second delivery",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home, root } = daemon.place;
    const { row, reply, cut, source, launchSource } = await interrupt(daemon, "missing");
    expect(reply).toBeInstanceOf(Error);
    expect(cut).toMatchObject({ phase: "sent", request: row.receipt.request });
    expect(launchSource).toBe(source);
    using _writer = writer(root);
    expect((await completed(daemon)).slots).toMatchObject([
      { run: row.receipt.request.run, state: "quarantined", disposition: "uncertain" },
    ]);
    expect(await ledger(home)).toEqual([row]);
  },
  TIMEOUT_MS,
);

test(
  "contradictory outcomes for the same application cannot award either grade",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home, root } = daemon.place;
    const { row, reply, cut, source, launchSource } = await interrupt(daemon, "conflict");
    expect(reply).toBeInstanceOf(Error);
    expect(cut).toMatchObject({ phase: "sent", request: row.receipt.request });
    expect(launchSource).toBe(source);
    const { run } = row.receipt.request;
    {
      using _writer = writer(root);
      expect((await completed(daemon)).slots).toMatchObject([{ run, state: "quarantined" }]);
    }
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    expect(new Endpoints(store).read(run)?.fault).toContain("Conflicting endpoint application");
    expect(await ledger(home)).toEqual([row]);
  },
  TIMEOUT_MS,
);

interface Cancellation {
  readonly before: Batch;
  readonly batch: Batch;
  readonly final: Batch;
}

async function cancelled(daemon: PlainDaemon, slots: readonly Item[]): Promise<Cancellation> {
  const { home, root } = daemon.place;
  using _writer = writer(root);
  const pending = send(daemon, submission(home, "cancel", slots));
  await applied(home, CAPACITY);
  const before = result(await send(daemon, { action: "show" }));
  const batch = result(await send(daemon, { action: "cancel" }));
  return { before, batch, final: result(await pending) };
}

interface Retirement {
  readonly pending: number;
  readonly launches: readonly { status: string; cut: Cut }[];
}

async function retired(root: string, rows: readonly Application[]): Promise<Retirement> {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const endpoints = new Endpoints(store);
  const launches: { status: string; cut: Cut }[] = [];
  for (const { receipt } of rows) {
    const { run } = receipt.request;
    const row = endpoints.read(run);
    if (!row) {
      throw new Error("Lost the cancelled endpoint");
    }
    const launch = await command(root, { op: "inspect", launchKey: row.key });
    const { cut } = new ReactionStore(store).read(run);
    launches.push({ status: launch.status, cut });
  }
  return { pending: endpoints.pending().length, launches };
}

test(
  "cancellation with two applications in flight retires both and fences queued work across restart",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home, root } = daemon.place;
    const { before, batch, final } = await cancelled(daemon, WORK.slice(0, WITH_QUEUE));
    expect(before.slots.filter(({ state }) => state === "active")).toHaveLength(CAPACITY);
    expect(before.slots.filter(({ state }) => state === "queued")).toHaveLength(1);
    expect(final.slots).toEqual(batch.slots);
    const rows = await ledger(home);
    expect(rows).toHaveLength(CAPACITY);
    const active = new Set(rows.map(({ receipt }) => receipt.request.run));
    expect(batch.slots.filter(({ run }) => !active.has(run))).toMatchObject([{ state: "cancelled" }]);
    expect(batch.slots.every(({ state }) => state === "quarantined" || state === "cancelled")).toBe(true);
    await Bun.write(`${home}/release`, "late");
    {
      using _writer = writer(root);
      expect((await completed(daemon)).slots).toEqual(batch.slots);
    }
    const { pending, launches } = await retired(root, rows);
    expect(pending).toBe(0);
    for (const { status, cut } of launches) {
      expect(status).toBe("settled");
      expect(cut.phase).toBe("closed");
      expect(cut.receipt).toBeUndefined();
    }
    const fleet = await daemon.host.call("fleet", { args: { action: "snapshot" }, read: readFleetReply });
    expect(fleet).toMatchObject({ ok: true, value: { tasks: [] } });
    expect(await ledger(home)).toHaveLength(CAPACITY);
  },
  TIMEOUT_MS,
);
