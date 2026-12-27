import { expect, test } from "bun:test";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { canonicalWorkspacePath } from "../src/adapters/host-files/confined-path.adapter.ts";
import { pipeline, preview } from "./_program-entry.ts";
import { cli, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

const EXPECTED_BUILDS = 4;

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
    const terminal = await snapshot(daemon, "scratch");
    expect(terminal.history.admission.plan.objective.action).toBe("terminal.waitExit");
    expect(terminal.endpoint.terminalSeat).toBe("scratch");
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
    expect(await cli(place, "ps")).toMatchObject({ result: { programs: ["scratch", "lookup"] } });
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

test(
  "literal argv survives command admission, a daemon crash and a repeated launch",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { place, host } = session.daemon;
    const executable = `${place.home}/echo.ts`;
    await Bun.write(executable, '#!/bin/sh\nprintf "%s\\n" "$@" >> received\nexec cat\n');
    expect(await Bun.spawn(["chmod", "700", executable]).exited).toBe(0);
    const args = ["--root", "other", "--json", "--id", "not-a-run", "one ; two", ""];
    await cli(place, "run", "--id", "literal", executable, ...args);
    const before = await host.result({ seat: "literal" });
    expect(before).toMatchObject({ ok: true, value: { state: "running" } });
    const again = await session.restart();
    await again.host.runProgram({
      id: "literal",
      argv: [executable, ...args],
      cwd: canonicalWorkspacePath(place.home),
    });
    expect(await again.host.result({ seat: "literal" })).toEqual(before);
    expect(await Bun.file(`${place.home}/received`).text()).toBe(`${args.join("\n")}\n`);
    expect(
      (await snapshot(again, "literal")).history.entries.filter((entry) => entry.input.kind === "dispatch"),
    ).toHaveLength(1);
    await cli(place, "cancel", "literal");
    expect(await again.host.alive("literal")).toMatchObject({ ok: true, value: { isAlive: false } });
    expect(await again.host.replayProgram({ id: "literal" })).toMatchObject({ phase: "closed" });
  },
  LIMIT_MS,
);
