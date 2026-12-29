import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readSeatInfoResult } from "@seatd/protocol/verb-seat-info";
import { ISOLATED_SPAWN, ISOLATION_RECONCILE, ISOLATION_STATUS } from "@seatd/protocol/verb-spawn-isolated";
import { createSeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import type { TerminalHolderMemory } from "#features/seats/terminal-holder.memory.ts";
import type { HolderEvents, TerminalSpawn } from "#features/seats/terminal-holder.port.ts";
import { parseScopeName } from "#kernel/scope-name.ts";
import { awaitSeatGone, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, drive, refusalOf, unwrap } from "./_harness.ts";
import { resource } from "./_isolation.ts";
import { memoryHolder, memoryHolderRig, pauseHolderSpawns, terminalOf } from "./_memory-holder-rig.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);
const seat = "sample";
const STOP_FAILURES = 5;
async function start(
  daemon: BootedDaemon,
  holder: TerminalHolderMemory,
): Promise<{ terminal: ReturnType<typeof terminalOf>; sentinel: string }> {
  const reply = unwrap(
    await daemon.host.call("spawnIsolated", {
      args: {
        seat,
        mode: "ephemeral",
        argv: ["/bin/bash"],
        env: { fixture: "secret-value" },
        detached: true,
      },
      read: ISOLATED_SPAWN.readResult,
    }),
  );
  if (typeof reply.pid !== "number") {
    throw new Error("no isolated process");
  }
  const terminal = terminalOf(holder, reply.pid);
  const sentinel = `${terminal.spawn.cwd}/kept`;
  await Bun.write(sentinel, "evidence");
  return { terminal, sentinel };
}

test("a native seat waiting for the holder owns its name without an isolated reservation", async () => {
  const holder = memoryHolder();
  const gate = pauseHolderSpawns(holder);
  const daemon = await rig.bootOver(await rig.freshHome(), holder);
  const operator = await daemon.connect(daemon.hostToken);
  const native = daemon.host.spawn({ seat, provider: "/bin/bash" });
  try {
    await awaitValue(daemon, () => gate.isSpawning() || undefined, { what: "native launch pending" });
    const collision = await operator.call("spawnIsolated", {
      args: { seat, mode: "ephemeral", argv: ["/bin/bash"], detached: true },
      read: ISOLATED_SPAWN.readResult,
    });
    expect(refusalOf(collision).error).toBe("SPAWN_FAILED");
    const query = { args: { seat }, read: ISOLATION_STATUS.readResult };
    expect(unwrap(await operator.call("isolationStatus", query)).resources).toEqual([]);
  } finally {
    gate.release();
    operator.close();
    await native;
  }
  expect(unwrap(await daemon.host.list()).seats).toMatchObject([{ seat, pid: unwrap(await native).pid }]);
});

test("a live native owner can be stopped even when admission would stall on a survivor scan", async () => {
  const holder = memoryHolder();
  const scopes = createSeatScopesMemory({ isCapping: false });
  scopes.seedSurvivor(unwrap(parseScopeName("seatd-spawn-prior-00000000.scope")));
  const daemon = await rig.bootOver(await rig.freshHome(), holder, { scopes, maxSeats: 2 });
  const { pid } = unwrap(await daemon.host.spawn({ seat, provider: "/bin/bash" }));
  const terminal = terminalOf(holder, pid);
  const operator = await daemon.connect(daemon.hostToken);
  // The fleet is at capacity. Delay the manager's next scan until stop has been acknowledged.
  const gate = Promise.withResolvers<void>();
  const { listSurvivors } = scopes;
  scopes.listSurvivors = async (ms: number): ReturnType<typeof listSurvivors> => {
    await gate.promise;
    return listSurvivors(ms);
  };
  try {
    const collision = daemon.host.call("spawnIsolated", {
      args: { seat, mode: "ephemeral", argv: ["/bin/bash"], detached: true },
      read: ISOLATED_SPAWN.readResult,
    });
    const stopped = await drive(daemon.root, operator.stop(seat));
    gate.resolve();
    expect(refusalOf(await collision).error).toBe("SPAWN_FAILED");
    expect(unwrap(stopped).isKilled).toBe(true);
    await awaitSeatGone(daemon, seat, { what: "native seat exited" });
    expect(terminal.isOpen).toBe(false);
  } finally {
    gate.resolve();
    operator.close();
  }
});

test("failed scope stops preserve the workspace until the last descendant is confirmed gone", async () => {
  const scopes = createSeatScopesMemory({ isCapping: true });
  const holder = memoryHolder();
  const daemon = await rig.bootOver(await rig.freshHome(), holder, { scopes });
  const { terminal, sentinel } = await start(daemon, holder);
  const [scope] = scopes.running;
  if (scope === undefined) {
    throw new Error("no isolated scope");
  }
  const { resourceId } = await resource(daemon, seat);
  scopes.loseLeader(scope);
  scopes.failNextStops(STOP_FAILURES);
  terminal.end({ code: 0, signal: undefined });
  await awaitValue(
    daemon,
    async () => (await resource(daemon, seat)).cleanupStatus === "quarantined" || undefined,
    { what: "scope quarantine" },
  );
  expect(refusalOf(await daemon.host.recover()).error).toBe("BACKEND_DENIED");
  const declaration = { seat, provider: "/bin/bash", workDir: daemon.home.rootDir };
  expect(refusalOf(await daemon.host.declare(declaration)).error).toBe("BACKEND_DENIED");
  const reconcile = async (): Promise<void> => {
    unwrap(
      await daemon.host.call("isolationReconcile", {
        args: { resourceId },
        read: ISOLATION_RECONCILE.readResult,
      }),
    );
  };
  await reconcile();
  expect((await resource(daemon, seat)).reason).toBe("scope_unconfirmed");
  expect(scopes.running).toContain(scope);
  expect(await Bun.file(sentinel).text()).toBe("evidence");
  scopes.failNextStops(0);
  await reconcile();
  expect(scopes.running).not.toContain(scope);
  expect((await resource(daemon, seat)).cleanupStatus).toBe("reclaimed");
  expect(await Bun.file(sentinel).exists()).toBe(false);
});

test("an isolated seat's output log goes on across a daemon restart", async () => {
  const home = await rig.freshHome();
  const scopes = createSeatScopesMemory({ isCapping: true });
  const holder = memoryHolder();
  const outputLog = `${home.dir}/isolated.log`;
  const encoder = new TextEncoder();
  const first = await rig.bootOver(home, holder, { scopes });
  const { pid } = unwrap(
    await first.host.call("spawnIsolated", {
      args: { seat, mode: "ephemeral", argv: ["/bin/bash"], outputLog },
      read: ISOLATED_SPAWN.readResult,
    }),
  );
  if (typeof pid !== "number") {
    throw new Error("no isolated process");
  }
  const terminal = terminalOf(holder, pid);
  const logged = (daemon: BootedDaemon, text: string): Promise<true> =>
    awaitValue(daemon, async () => (await Bun.file(outputLog).text()) === text || undefined, {
      what: `${JSON.stringify(text)} in the log`,
    });
  terminal.emit(encoder.encode("before\n"));
  await logged(first, "before\n");
  await first.stop();

  const next = await rig.bootOver(home, holder, { scopes });
  const adopted = unwrap(await next.host.call("seatInfo", { args: { seat }, read: readSeatInfoResult }));
  expect(adopted).toMatchObject({ state: "live", outputLog });
  terminal.emit(encoder.encode("after\n"));
  await logged(next, "before\nafter\n");
});

// The holder is an edge: keep a syntactically valid tag but return the wrong owner on takeover.
function changeHeldIdentity(holder: TerminalHolderMemory): void {
  const { connect, identity } = holder;
  holder.connect = async (events: HolderEvents): ReturnType<TerminalHolderMemory["connect"]> => {
    const connected = await connect(events);
    if (!connected.ok) {
      return connected;
    }
    const connection = connected.value;
    return {
      ...connected,
      value: {
        ...connection,
        spawn(request: TerminalSpawn): ReturnType<typeof connection.spawn> {
          const { tag } = request;
          if (tag === null || typeof tag !== "object" || Array.isArray(tag)) {
            throw new Error("missing tag");
          }
          if (holder.identity.instance !== identity.instance) {
            return connection.spawn(request);
          }
          expect(tag).toHaveProperty("kind", "isolated");
          expect(tag).not.toHaveProperty("token");
          expect(tag).not.toHaveProperty("env");
          expect(tag).not.toHaveProperty("launch");
          return connection.spawn({ ...request, tag: { ...tag, seat: "other" } });
        },
      },
    };
  };
}

test("mismatched holder identity quarantines only that life, not a native seat reusing its id", async () => {
  const home = await rig.freshHome();
  const scopes = createSeatScopesMemory({ isCapping: true });
  const holder = memoryHolder();
  changeHeldIdentity(holder);
  const first = await rig.bootOver(home, holder, { scopes });
  const { terminal, sentinel } = await start(first, holder);
  await first.stop();
  const next = await rig.bootOver(home, holder, { scopes });
  unwrap(await next.host.call("isolationReconcile", { args: {}, read: ISOLATION_RECONCILE.readResult }));
  const row = await resource(next, seat);
  expect(row.cleanupStatus).toBe("quarantined");
  expect(row.reason).toBe("holder_mismatch");
  expect(terminal.isOpen).toBe(true);
  expect(await Bun.file(sentinel).text()).toBe("evidence");
  expect(scopes.running).toHaveLength(1);

  await next.stop();
  const { instance } = holder.identity;
  holder.crash();
  holder.start();
  expect(holder.identity.instance).not.toBe(instance);
  const restarted = await rig.bootOver(home, holder, { scopes });
  const native = "native";
  const { pid } = unwrap(await restarted.host.spawn({ seat: native, provider: "/bin/bash" }));
  const nativeTerminal = terminalOf(holder, pid);
  expect(terminal.id).toBe(1);
  expect(nativeTerminal.id).toBe(terminal.id);
  await restarted.stop();
  const adopted = await rig.bootOver(home, holder, { scopes });
  expect(unwrap(await adopted.host.list()).seats).toMatchObject([{ seat: native, pid }]);
  unwrap(await adopted.host.write({ seat: native, bytes: "hello" }));
  expect(nativeTerminal.written.map((bytes) => new TextDecoder().decode(bytes))).toContain("hello");
  expect((await resource(adopted, seat)).reason).toBe("holder_mismatch");
  expect(await Bun.file(sentinel).text()).toBe("evidence");
});
