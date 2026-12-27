import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import { identityOf, stopSameProcess } from "../../feature-daemon/e2e/_real-holder.ts";
import type { Lifetime } from "../src/run/lifetime.types.ts";
import type { Cut, History } from "../src/run/reactions.policy.ts";
import { pipeline, preview } from "./_program-entry.ts";

const CLI = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));
const SETTINGS: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: Bun.fileURLToPath(
    new URL("../../pipe/src/main.ts", import.meta.url),
  ),
  [SEATD_VARIABLE.allowUncapped.current]: "1",
  [SEATD_VARIABLE.terminalHolder.current]: "on",
};
const EXPECTED_BUILDS = 4;
const LIMIT_MS = 120_000;

async function cli(place: PlainPlace, ...args: string[]): Promise<unknown> {
  const child = Bun.spawn([process.execPath, CLI, "--root", place.root, "--json", ...args], {
    cwd: place.home,
    env: Object.fromEntries([
      ["HOME", place.home],
      ["PATH", Bun.env.PATH],
    ]),
    stdin: "ignore",
    stderr: "pipe",
    stdout: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`${args[0]}: ${err}${out}`);
  }
  return JSON.parse(out);
}

async function snapshot(
  daemon: PlainDaemon,
  id: string,
): Promise<{ history: History; cut: Cut; endpoint: Lifetime }> {
  return JSON.parse(JSON.stringify(await daemon.host.programs.show({ id })));
}

async function change(
  daemon: PlainDaemon,
  id: string,
  { key, event = "revision" }: { key: string; event?: string },
): Promise<void> {
  await daemon.host.programs.keyed({ id, scope: "changes", key, event, payload: { head: key } });
}

async function startPreview(daemon: PlainDaemon, id: string): Promise<unknown> {
  const { place } = daemon;
  await Bun.write(`${place.home}/${id}.ts`, preview(place.home, id));
  const result = await cli(place, "run", `${id}.ts`, "--id", id);
  await change(daemon, id, { key: "one" });
  return result;
}

async function isolated(
  resources: AsyncDisposableStack,
): Promise<{ daemon: PlainDaemon; restart(): Promise<PlainDaemon> }> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  let daemon = await bootPlainDaemon(place, SETTINGS);
  const pid = (await daemon.logLines()).find(
    (line) => line.message === "connected to the terminal holder",
  )?.pid;
  const identity = pid && identityOf(pid);
  if (pid && identity) {
    resources.defer(() => stopSameProcess(pid, identity));
  }
  resources.defer(() => daemon.close());
  if (!identity) {
    throw new Error("Missing internal holder identity");
  }
  return {
    daemon,
    async restart(): Promise<PlainDaemon> {
      await daemon.kill();
      daemon = await bootPlainDaemon(place, SETTINGS);
      return daemon;
    },
  };
}

test(
  "one daemon starts commands and compiled programs; replay does not need a second service",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { place } = daemon;
    await expect(Bun.file(`${place.root}/workflows.sock`).stat()).rejects.toMatchObject({ code: "ENOENT" });
    await cli(place, "run", "--id", "scratch", "cat");
    expect(await cli(place, "inspect", "scratch")).toMatchObject({ id: "scratch", kind: "terminal" });
    await cli(place, "send", "scratch", "literal ; text");
    await cli(place, "stop", "scratch");
    await Bun.write(`${place.home}/lookup.ts`, pipeline(place.home));
    await cli(place, "build", "lookup.ts", "-o", "lookup.plan.json", "--map", "lookup.map.json");
    expect(await cli(place, "check", "lookup.ts")).toMatchObject({ ok: true });
    expect(await cli(place, "check", "lookup.plan.json")).toMatchObject({ ok: true });
    const plan = await Bun.file(`${place.home}/lookup.plan.json`).json();
    await Bun.write(`${place.home}/different.json`, JSON.stringify({ ...plan.objective, timeoutMs: 1 }));
    await expect(cli(place, "check", "lookup.plan.json", "--objective", "different.json")).rejects.toThrow();
    const result = await cli(place, "run", "lookup.ts", "orchard", "--id", "lookup");
    expect(result).toMatchObject({ id: "lookup", cut: { disposition: "success" } });
    const { history: lookupHistory } = await snapshot(daemon, "lookup");
    const receipts = lookupHistory.entries.flatMap(({ input }) => {
      if (input.kind === "receipt") {
        return [input.receipt];
      }
      return [];
    });
    expect(receipts.map((receipt) => receipt.request.action)).toEqual(["upper.convert", "match.find"]);
    expect(receipts[1]?.fields?.stdout).toContain("ORCHARD");
    await Bun.write(`${place.home}/history.json`, JSON.stringify(lookupHistory));
    expect(await cli(place, "replay", "lookup.plan.json", "history.json")).toMatchObject({
      disposition: "success",
    });
    expect(await cli(place, "ps")).toMatchObject({ result: { programs: ["lookup"] } });
    const reopened = await session.restart();
    expect(await reopened.host.replayProgram({ id: "lookup" })).toMatchObject({ disposition: "success" });
  },
  LIMIT_MS,
);

test(
  "a keyed cluster recovers, drains dependents and leaves its shared service available",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    let { daemon } = session;
    const { place } = daemon;
    await Bun.write(`${place.home}/builds`, "");
    expect(await startPreview(daemon, "preview")).toMatchObject({ cut: { phase: "waiting" } });
    expect(await startPreview(daemon, "neighbor")).toMatchObject({ cut: { phase: "waiting" } });
    await change(daemon, "preview", { key: "two" });
    await change(daemon, "preview", { key: "one", event: "done" });
    const before = await snapshot(daemon, "preview");
    expect(before.cut.keyedScopes?.changes).toMatchObject({ activeKey: "two", supersededKeys: ["one"] });
    expect(before.cut.archivedReplies?.at(-1)).toMatchObject({ key: "one" });
    expect(await cli(place, "inspect", "preview")).not.toBeNull();
    daemon = await session.restart();
    const restored = await snapshot(daemon, "preview");
    expect(restored.endpoint.fault).toBeUndefined();
    expect(restored.endpoint.leaseBindings?.checker?.fence).toBeGreaterThan(
      before.endpoint.leaseBindings?.checker?.fence ?? 0,
    );
    expect(restored.endpoint.leaseBindings?.server?.fence).toBeGreaterThan(
      before.endpoint.leaseBindings?.server?.fence ?? 0,
    );
    expect(restored.endpoint.key).toBe(before.endpoint.key);
    expect(restored.cut.keyedScopes).toEqual(before.cut.keyedScopes);
    await change(daemon, "preview", { key: "two", event: "done" });
    const settled = await snapshot(daemon, "preview");
    const { cut, history } = settled;
    expect(cut.disposition).toBe("success");
    const drained = history.entries.flatMap(({ input }) => {
      if (input.kind !== "drainFinalizer") {
        return [];
      }
      return [cut.finalizers?.find((finalizer) => finalizer.id === input.id)?.action];
    });
    expect(drained).toEqual(["checker.prompt", "server.kill"]);
    await change(daemon, "neighbor", { key: "two" });
    const neighbor = await snapshot(daemon, "neighbor");
    const builds = neighbor.history.entries.filter(
      ({ input }) => input.kind === "receipt" && input.receipt.outcome === "Built",
    );
    expect(builds).toHaveLength(2);
    const calls = (await Bun.file(`${daemon.place.home}/builds`).text())
      .trim()
      .split("\n")
      .map((line): { pid: number } => JSON.parse(line));
    expect(calls).toHaveLength(EXPECTED_BUILDS);
    expect(new Set(calls.map(({ pid }) => pid)).size).toBe(1);
    await daemon.host.stopProgram({ id: "neighbor" });
    expect(await cli(place, "replay", "preview")).toMatchObject({ disposition: "success" });
    expect((await snapshot(daemon, "preview")).history).toEqual(settled.history);
  },
  LIMIT_MS,
);

test(
  "a shared receipt is replayed only for the admitted client snapshot",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    await Bun.write(`${place.home}/builds`, "");
    await startPreview(daemon, "reader");
    const { history } = await snapshot(daemon, "reader");
    const receipt = history.entries.find(
      ({ input }) => input.kind === "receipt" && input.receipt.outcome === "Built",
    )?.input;
    if (receipt?.kind !== "receipt") {
      throw new Error("Missing build receipt");
    }
    expect(receipt.receipt.request.ticket).toMatchObject({
      provider: "pool",
      revision: "r1",
      client: "reader",
    });
    expect(receipt.receipt.served).toBe("r1");
    await Bun.write(`${place.home}/plan.json`, JSON.stringify(history.admission.plan));
    const entries = history.entries.map((entry) => {
      if (entry.input === receipt) {
        return { ...entry, input: { ...receipt, receipt: { ...receipt.receipt, served: "old" } } };
      }
      return entry;
    });
    await Bun.write(`${place.home}/wrong.json`, JSON.stringify({ ...history, entries }));
    await expect(cli(place, "replay", "plan.json", "wrong.json")).rejects.toThrow();
    await daemon.host.stopProgram({ id: "reader" });
  },
  LIMIT_MS,
);
