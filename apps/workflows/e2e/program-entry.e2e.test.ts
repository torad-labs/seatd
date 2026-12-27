import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bootPlainDaemon, type PlainDaemon, type PlainPlace, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { identityOf, stopSameProcess } from "../../feature-daemon/e2e/_real-holder.ts";
import type { Lifetime } from "../src/run/lifetime.types.ts";
import type { Cut, History } from "../src/run/reactions.policy.ts";
import { pipeline, preview } from "./_program-entry.ts";

const CLI = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));
const settings = {
  [SEATD_VARIABLE.managedLauncher.current]: Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url)),
  [SEATD_VARIABLE.allowUncapped.current]: "1",
  SEATD_TERMINAL_HOLDER: "on",
};
const LIMIT_MS = 120_000;

async function cli(place: PlainPlace, ...args: string[]): Promise<unknown> {
  const child = Bun.spawn([process.execPath, CLI, "--root", place.root, "--json", ...args], {
    cwd: place.home,
    env: { HOME: place.home, PATH: Bun.env.PATH },
    stdin: "ignore",
    stderr: "pipe",
    stdout: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(args[0] + ": " + err + out);
  }
  return JSON.parse(out);
}

async function snapshot(daemon: PlainDaemon, id: string): Promise<{ history: History; cut: Cut; endpoint: Lifetime }> {
  return JSON.parse(JSON.stringify(await daemon.host.programs.show({ id })));
}

async function change(daemon: PlainDaemon, id: string, key: string, event = "revision"): Promise<void> {
  await daemon.host.programs.keyed({ id, scope: "changes", key, event, payload: { head: key } });
}

async function dispatch(daemon: PlainDaemon): Promise<void> {
  const { place } = daemon;
  await Bun.write(place.home + "/lookup.ts", pipeline(place.home));
  await cli(place, "build", "lookup.ts", "-o", "lookup.plan.json", "--map", "lookup.map.json");
  expect(await cli(place, "check", "lookup.ts")).toMatchObject({ ok: true });
  expect(await cli(place, "check", "lookup.plan.json")).toMatchObject({ ok: true });
  const plan = await Bun.file(place.home + "/lookup.plan.json").json();
  await Bun.write(place.home + "/different.json", JSON.stringify({ ...plan.objective, timeoutMs: 1 }));
  await expect(cli(place, "check", "lookup.plan.json", "--objective", "different.json")).rejects.toThrow();
  const result = await cli(place, "run", "lookup.ts", "orchard", "--id", "lookup");
  expect(result).toMatchObject({ id: "lookup", cut: { disposition: "success" } });
  const { history } = await snapshot(daemon, "lookup");
  const receipts = history.entries.flatMap(({ input }) => input.kind === "receipt" ? [input.receipt] : []);
  expect(receipts.map((receipt) => receipt.request.action)).toEqual(["upper.convert", "match.find"]);
  expect(receipts[1]?.fields?.stdout).toContain("ORCHARD");
  await Bun.write(place.home + "/history.json", JSON.stringify(history));
  expect(await cli(place, "replay", "lookup.plan.json", "history.json")).toMatchObject({ disposition: "success" });
}

async function startPreview(daemon: PlainDaemon, id: string): Promise<void> {
  const { place } = daemon;
  await Bun.write(place.home + "/" + id + ".ts", preview(place.home, id));
  expect(await cli(place, "run", id + ".ts", "--id", id)).toMatchObject({ cut: { phase: "waiting" } });
  await change(daemon, id, "one");
}

async function verifyDrain(daemon: PlainDaemon): Promise<void> {
  await change(daemon, "preview", "two", "done");
  const { cut, history } = await snapshot(daemon, "preview");
  expect(cut.disposition).toBe("success");
  const drained = history.entries.flatMap(({ input }) => {
    if (input.kind !== "drainFinalizer") {
      return [];
    }
    return [cut.finalizers?.find((item) => item.id === input.id)?.action];
  });
  expect(drained).toEqual(["checker.prompt", "server.kill"]);
  await change(daemon, "neighbor", "two");
  const neighbor = await snapshot(daemon, "neighbor");
  const builds = neighbor.history.entries.filter(({ input }) =>
    input.kind === "receipt" && input.receipt.outcome === "Built");
  expect(builds).toHaveLength(2);
  const calls = (await Bun.file(daemon.place.home + "/builds").text()).trim().split("\n")
    .map((line): { pid: number } => JSON.parse(line));
  expect(calls).toHaveLength(4);
  expect(new Set(calls.map(({ pid }) => pid)).size).toBe(1);
  await daemon.host.stopProgram({ id: "neighbor" });
}

test("one private daemon dispatches ordinary binaries, recovers a keyed cluster and replays without writing", async () => {
  const place = await plainPlace("private");
  await using resources = new AsyncDisposableStack();
  resources.defer(() => removePlace(place));
  let daemon = await bootPlainDaemon(place, settings);
  const pid = (await daemon.logLines()).find((line) => line.message === "connected to the terminal holder")?.pid;
  const identity = pid && identityOf(pid);
  if (pid && identity) {
    resources.defer(() => stopSameProcess(pid, identity));
  }
  resources.defer(() => daemon.close());
  expect(identity).toBeTruthy();
  await expect(Bun.file(place.root + "/workflows.sock").stat()).rejects.toMatchObject({ code: "ENOENT" });
  await cli(place, "run", "--id", "scratch", "cat");
  expect(await cli(place, "inspect", "scratch")).toMatchObject({ id: "scratch", kind: "terminal" });
  await cli(place, "send", "scratch", "literal ; text");
  await cli(place, "stop", "scratch");
  await dispatch(daemon);
  expect(await cli(place, "ps")).toMatchObject({ programs: ["lookup"] });
  await Bun.write(place.home + "/builds", "");
  await startPreview(daemon, "preview");
  await startPreview(daemon, "neighbor");
  await change(daemon, "preview", "two");
  await change(daemon, "preview", "one", "done");
  const before = await snapshot(daemon, "preview");
  expect(before.cut.keyedScopes?.changes).toMatchObject({ activeKey: "two", supersededKeys: ["one"] });
  expect(before.cut.archivedReplies?.at(-1)).toMatchObject({ key: "one" });
  expect(await cli(place, "inspect", "preview")).not.toBeNull();
  await daemon.kill();
  daemon = await bootPlainDaemon(place, settings);
  const restored = await snapshot(daemon, "preview");
  expect(restored.endpoint.key).toBe(before.endpoint.key);
  expect(restored.cut.keyedScopes).toEqual(before.cut.keyedScopes);
  await verifyDrain(daemon);
  const settled = await snapshot(daemon, "preview");
  expect(await cli(place, "replay", "preview")).toMatchObject({ disposition: "success" });
  expect((await snapshot(daemon, "preview")).history).toEqual(settled.history);
  expect(await daemon.host.replayProgram({ id: "lookup" })).toMatchObject({ disposition: "success" });
}, LIMIT_MS);
