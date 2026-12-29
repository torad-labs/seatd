import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import { PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import { createCleanups } from "./_cleanups.ts";
import { loseResponse } from "./_endpoint-loss.ts";
import { catalog, PEER } from "./_endpoint-peer.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { until } from "./_holder-activity-rig.ts";
import {
  DEADLINE,
  launchKey,
  managedFixture,
  type Ready,
  ready,
  receiptFor,
  settle,
} from "./_managed-pipe.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const { home, boot } = managedFixture(cleanups);
const task = { id: "sum", attempt: 1 };
const bundle = "arithmetic";
const changes = [
  { key: "deposit", increment: 13, value: 13 },
  { key: "withdraw", increment: -5, value: 8 },
] as const;

function add(row: Ready, id: string, delta: number): Extract<ManagedRequest, { op: "action" }> {
  return {
    op: "action",
    launchKey,
    episode: row.episode,
    task,
    action: {
      id,
      source: row.source,
      sender: row.seat,
      expectedChild: row.child,
      expectedGeneration: row.generation,
      workId: `${task.id}:${task.attempt}`,
      class: "ordinary",
      kind: "add",
      payload: { delta },
    },
  };
}

// The fixture fits in one segment. Leave any incomplete last line for the next snapshot.
async function journal(row: Ready): Promise<readonly PipeStreamV2Frame[]> {
  const bytes = await Bun.file(`${row.directory}/journal.ndjson`).bytes();
  const { frames, failure } = new PipeStreamV2Decoder().push(bytes);
  if (failure !== undefined) {
    throw new Error(failure.reason);
  }
  return frames;
}

async function totalFor(row: Ready, key: string): Promise<PipeStreamV2Frame> {
  return await until(
    async () =>
      (await journal(row)).find(
        (frame) => frame.kind === "fact" && frame.fact === "total" && frame.payload.key === key,
      ),
    `the counter result for ${key}`,
    DEADLINE,
  );
}

async function result(row: Ready, change: (typeof changes)[number]): Promise<void> {
  const { key, value } = change;
  const total = await totalFor(row, key);
  expect(total).toMatchObject({
    source: row.source,
    child: row.child,
    generation: row.generation,
    catalogRev: 1,
    evidence: "protocol",
    payload: { key, value },
  });
}

async function applied(host: SeatdClient, row: Ready, id: string): Promise<void> {
  const receipt = await receiptFor(host, id);
  expect(receipt).toMatchObject({ id, sender: row.seat, generation: row.generation, outcome: "applied" });
}

async function rejectStale(host: SeatdClient, row: Ready, delta: number): Promise<void> {
  const stale = add(row, "stale", delta);
  const action = { ...stale.action, expectedGeneration: row.generation - 1 };
  const refused = refusalOf(await managed(host, { ...stale, action }));
  expect(refused.error).toBe("BACKEND_DENIED");
  expect(refused.reason).toContain("generation");
  expect(unwrap(await managed(host, { op: "lookup", launchKey, id: action.id })).receipt).toBeNull();
}

test(
  "one assignment recovers a lost counter reply by key and rejects an old generation",
  async () => {
    const place = await home();
    const daemon = await boot(place);
    const { host } = daemon;
    const ledger = `${place.home}/ledger`;
    const argv = [process.execPath, PEER, ledger];
    const adapter = JSON.stringify({ kind: "executable", argv: [process.execPath, PEER] });
    unwrap(await managed(host, { op: "reserve", bundle, ids: [task.id] }));
    unwrap(
      await managed(host, {
        op: "launch",
        launchKey,
        session: "counter",
        seat: "calculator",
        template: { id: "counter", workspace: "shared", cwd: place.home, argv, adapter },
      }),
    );
    const row = await ready(host);
    const advertised = (await journal(row)).find((frame) => frame.kind === "catalog");
    expect(advertised).toMatchObject({ ...catalog, source: row.source, catalogRev: 1 });
    const assignment = {
      launchKey,
      bundle,
      episode: row.episode,
      id: task.id,
      goal: "sum",
      criteria: "total",
    };
    expect(unwrap(await managed(host, { op: "assign", ...assignment })).task).toMatchObject(task);

    const [first, second] = changes;
    const request = add(row, first.key, first.increment);
    await loseResponse(daemon, request, () => result(row, first));
    await applied(host, row, first.key);

    await rejectStale(host, row, first.increment);

    const reply = unwrap(await managed(host, add(row, second.key, second.increment)));
    expect(reply.receipt?.id).toBe(second.key);
    await applied(host, row, second.key);
    await result(row, second);
    await settle(host, row.episode);
    await applied(host, row, first.key);
    const entries = await Bun.file(ledger).text();
    expect(entries.split("\n").map((line): unknown => JSON.parse(line))).toEqual([...changes]);
  },
  DEADLINE,
);
