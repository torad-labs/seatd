import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { applied, DEADLINE, launchKey, type Ready, ready, settle } from "./_managed-pipe.ts";
import { METER_PEER } from "./_meter-peer.ts";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const launcher = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const settings: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: launcher,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};
const bundle = "measure";
const original = { id: "original", attempt: 1 } as const;
const assign = { op: "assign", launchKey, bundle, goal: "proof", criteria: "result" } as const;

async function open(adapter: string, argv: readonly string[]): Promise<{ daemon: PlainDaemon; row: Ready }> {
  const place = await plainPlace("private");
  cleanups.add(() => removePlace(place));
  const daemon = await bootPlainDaemon(place, settings);
  cleanups.add(() => daemon.close());
  const { host } = daemon;
  unwrap(await managed(host, { op: "reserve", bundle, ids: ["original", "next"] }));
  unwrap(
    await managed(host, {
      op: "launch",
      launchKey,
      session: "meter",
      seat: "writer",
      template: { id: "plan", workspace: "shared", cwd: place.home, argv, adapter },
    }),
  );
  const row = await ready(host);
  unwrap(await managed(host, { ...assign, id: original.id, episode: row.episode }));
  return { daemon, row };
}
async function show(host: SeatdClient, id: string): Promise<FleetTask> {
  const reply: { task: FleetTask } | { tasks: readonly FleetTask[] } = unwrap(
    await host.call("fleet", { args: { action: "show", id, attempt: 1 }, read: readFleetReply }),
  );
  if (!("task" in reply)) {
    throw new Error("missing task");
  }
  return reply.task;
}
async function send(host: SeatdClient, row: Ready): Promise<void> {
  unwrap(
    await managed(host, {
      op: "action",
      launchKey,
      episode: row.episode,
      task: original,
      action: {
        source: row.source,
        sender: row.seat,
        id: "brief",
        workId: "original:1",
        expectedChild: row.child,
        expectedGeneration: row.generation,
        class: "ordinary",
        kind: "input",
        payload: { text: "measure" },
      },
    }),
  );
}
const INTERVAL = 20;
const BILLED_TOKENS = 37;
async function waitForMeter(row: Ready): Promise<void> {
  const deadline = Date.now() + DEADLINE;
  while (Date.now() < deadline) {
    const meter = Bun.file(`${row.directory}/usage.json`);
    if ((await meter.exists()) && (await meter.text()).includes("seatd_context_tokens")) {
      return;
    }
    await Bun.sleep(INTERVAL);
  }
  throw new Error("launcher did not publish its usage");
}
test(
  "Fleet charges the real ACP meter before report; context is not token burn",
  async () => {
    const {
      daemon: { host },
      row,
    } = await open("acp", [process.execPath, METER_PEER]);
    await send(host, row);
    await waitForMeter(row);
    const work = { ...original, episode: row.episode };
    const report = unwrap(await managed(host, { ...work, op: "report", artifact: "proof" }));
    expect(report.task).toMatchObject({
      tokens: 37,
      contextTokens: 9000,
      provenances: ["session/prompt", "seatd_context_tokens"],
    });
    expect(report.task.costUsd).toBeUndefined();
    unwrap(await managed(host, { ...work, op: "archive" }));
    await settle(host, row.episode);
    expect((await show(host, original.id)).tokens).toBe(BILLED_TOKENS);
  },
  DEADLINE,
);

async function publish(row: Ready): Promise<void> {
  const base = {
    attemptId: "original:1",
    workId: "original:1",
    owner: row.seat,
    generation: row.generation,
    scope: "session",
  };
  const spend = {
    ...base,
    measurementId: "a",
    measurement: "spend",
    mode: "cumulative",
    unit: "USD",
    quantity: 41,
    delta: 1.5,
    provenance: "result.total_cost_usd",
  };
  const burn = {
    ...base,
    measurementId: "b",
    measurement: "tokens",
    mode: "incremental",
    unit: "tokens",
    quantity: 17,
    delta: 17,
    provenance: "result.usage",
  };
  const records = [
    spend,
    burn,
    burn,
    { ...burn, workId: "next:1", attemptId: "next:1" },
    {
      ...burn,
      measurementId: "c",
      measurement: "context",
      mode: "snapshot",
      quantity: 5000,
      delta: 0,
      provenance: "seatd_context_tokens",
    },
    { ...spend, measurementId: "d", provenance: "seatd_context_tokens" },
    { ...burn, measurementId: "e", owner: "wrong" },
    { ...burn, measurementId: "f", generation: 2 },
    {
      ...burn,
      measurementId: "g",
      measurement: "time",
      unit: "s",
      quantity: 2,
      delta: 2,
      provenance: "clock",
    },
  ];
  const path = `${row.directory}/usage.json`;
  await Bun.write(path, JSON.stringify({ records, generation: 1, attempts: {}, rejections: [] }));
  expect(await Bun.spawn(["chmod", "600", path]).exited).toBe(0);
}
test(
  "late and duplicate measurements follow the archived work, never the next owner",
  async () => {
    const { daemon, row } = await open("raw", ["/bin/cat"]);
    const { host, place } = daemon;
    const { episode } = row;
    await send(host, row);
    expect(await applied(host)).toBe("applied");
    const work = { ...original, episode };
    unwrap(await managed(host, { op: "cancel", ...work }));
    unwrap(await managed(host, { op: "archive", ...work }));
    unwrap(await managed(host, { ...assign, id: "next", episode }));
    await publish(row);
    const expected = {
      tokens: 17,
      costUsd: 1.5,
      contextTokens: 5000,
      meteredMs: 2000,
      provenances: ["result.total_cost_usd", "result.usage", "seatd_context_tokens", "clock"],
    };
    expect(await show(host, original.id)).toMatchObject(expected);
    expect(await show(host, original.id)).toMatchObject(expected);
    expect((await show(host, "next")).tokens).toBeUndefined();
    await daemon.kill();
    const second = await bootPlainDaemon(place, settings);
    cleanups.add(() => second.close());
    const adopted = await ready(second.host);
    expect(await show(second.host, original.id)).toMatchObject(expected);
    expect((await show(second.host, "next")).costUsd).toBeUndefined();
    await settle(second.host, adopted.episode);
  },
  DEADLINE,
);
