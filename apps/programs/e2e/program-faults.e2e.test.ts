import { expect, test } from "bun:test";
import { compileReactions } from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  bootPlainDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../daemon/e2e/_plain-daemon.ts";
import { startRealHolder } from "../../daemon/e2e/_real-holder.ts";
import { ReactionStore } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { rules } from "../src/composition/_inspection.ts";
import { acquire } from "../src/composition/platform.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { launch } from "../src/run/program.service.ts";

const settings = {
  [SEATD_VARIABLE.terminalHolder.current]: "on",
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};
const seat = "survivor";
const waitMs = 10_000;
const testMs = 30_000;
const timeoutMs = 2000;

async function setup(
  resources: AsyncDisposableStack,
): Promise<{ root: string; path: string; boot(): Promise<PlainDaemon> }> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const holder = await startRealHolder(place.root);
  resources.defer(() => holder.stop());
  return {
    root: place.root,
    path: `${place.root}/workflows.sqlite`,
    async boot(): Promise<PlainDaemon> {
      const daemon = await bootPlainDaemon(place, settings);
      resources.defer(() => daemon.close());
      return daemon;
    },
  };
}

async function terminal({ host, place }: PlainDaemon): Promise<boolean> {
  const spawned = await host.spawn({ seat, provider: "cat", workDir: place.home });
  const list = await host.list();
  return (
    spawned.ok &&
    list.ok &&
    list.value.seats.some((row) => row.pid === spawned.value.pid) &&
    (await host.attach({ seat })).ok &&
    (await host.write({ seat, bytes: "still here\r" })).ok &&
    (await host.readScreen(seat)).ok
  );
}

test(
  "a corrupt program store stays intact and leaves terminals available",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { path, boot } = await setup(resources);
    const bad = "not a database";
    await Bun.write(path, bad);
    const daemon = await boot();
    await expect(daemon.host.listPrograms()).rejects.toThrow("Programs unavailable");
    expect(await Bun.file(path).text()).toBe(bad);
    expect(await terminal(daemon)).toBe(true);
  },
  testMs,
);

test(
  "a legacy workflow stays unfenced and leaves terminals available",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { path, boot } = await setup(resources);
    using store = new WorkflowStore(path);
    const graph = {
      id: "legacy",
      digest: "digest",
      plan: { version: 1 },
      status: "running",
      effects: [],
      cases: [],
    };
    store.db.run("INSERT INTO runs VALUES('legacy',1,'digest','running',?,0)", [JSON.stringify(graph)]);
    const daemon = await boot();
    await expect(daemon.host.listPrograms()).rejects.toThrow("drain");
    expect(store.read("legacy")).toEqual(graph);
    expect(await terminal(daemon)).toBe(true);
  },
  testMs,
);

test(
  "a held writer leaves terminals available and hands off without a daemon restart",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { root, path, boot } = await setup(resources);
    using writer = new DisposableStack();
    const lease = acquire(root);
    writer.defer(() => lease.release());
    const daemon = await boot();
    await expect(daemon.host.listPrograms()).rejects.toThrow("seatd-workflows");
    expect(await terminal(daemon)).toBe(true);
    writer.dispose();
    const limit = { deadline: Date.now() + waitMs, signal: AbortSignal.timeout(waitMs) };
    await changed(root, limit, async () => (await Bun.file(path).exists()) || undefined);
    expect(await daemon.host.listPrograms()).toEqual([]);
  },
  testMs,
);

const alarmGraceMs = 500;
for (const moment of ["boot", "alarm"]) {
  test(
    `bad snapshot at ${moment} leaves the next run and terminal available`,
    async () => {
      await using resources = new AsyncDisposableStack();
      const { path, boot } = await setup(resources);
      using store = new WorkflowStore(path);
      const plan = compileReactions("inspection", rules, { objective: { action: "inspect", timeoutMs } });
      const journal = new ReactionStore(store);
      for (const run of ["bad", "good"]) {
        journal.admit(launch({ run, plan, input: run }, run), Date.now());
      }
      const damage = (): void => {
        store.db.run("UPDATE reaction_runs SET snapshot='broken' WHERE run='bad'");
      };
      if (moment === "boot") {
        damage();
      }
      const daemon = await boot();
      if (moment === "alarm") {
        damage();
      }
      const until = journal.read("good").cut.deadline + alarmGraceMs;
      await Bun.sleep(new Date(until));
      expect(await daemon.host.programs.show({ id: "good" })).toMatchObject({ cut: { phase: "closed" } });
      expect(store.db.query("SELECT snapshot FROM reaction_runs WHERE run='bad'").get()).toEqual({
        snapshot: "broken",
      });
      expect((await daemon.logLines()).some(({ message }) => message?.includes("program bad"))).toBe(true);
      expect(await terminal(daemon)).toBe(true);
    },
    testMs,
  );
}
