import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { ISOLATED_SPAWN, ISOLATION_RECONCILE } from "@seatd/protocol/verb-spawn-isolated";
import { createSeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import type { TerminalHolderMemory } from "#features/seats/terminal-holder.memory.ts";
import type { HolderEvents, TerminalSpawn } from "#features/seats/terminal-holder.port.ts";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { resource } from "./_isolation.ts";
import { memoryHolder, memoryHolderRig, terminalOf } from "./_memory-holder-rig.ts";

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

// The holder is an edge: keep a syntactically valid tag but return the wrong owner on takeover.
function changeHeldIdentity(holder: TerminalHolderMemory): void {
  const { connect } = holder;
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
          expect(tag).not.toHaveProperty("token");
          expect(tag).not.toHaveProperty("env");
          expect(tag).not.toHaveProperty("launch");
          expect(tag).toHaveProperty("kind", "isolated");
          return connection.spawn({ ...request, tag: { ...tag, seat: "other" } });
        },
      },
    };
  };
}

test("a mismatched holder tag neither authorizes a native seat nor retires the held resource", async () => {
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
});
