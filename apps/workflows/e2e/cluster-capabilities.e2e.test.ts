import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { compileProgram } from "@seatd/workflow/reactions";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { startRealHolder } from "../../feature-daemon/e2e/_real-holder.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { programHost } from "../src/composition/program-host.ts";
import { client } from "../src/control/client.adapter.ts";
import { exchange } from "../src/control/socket.adapter.ts";
import { ServicePool } from "../src/run/service-pool.service.ts";
import {
  openTerminalEndpoint,
  retireTerminalEndpoint,
  terminalChecker,
} from "../src/run/terminal-endpoint.adapter.ts";
import { buildGate1Fixture } from "./_cluster-fixture.ts";

const LIMIT_MS = 45_000;
const CLEANUP_MS = 5000;
const HOLDER_ENV = "SEATD_TERMINAL_HOLDER";
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));

function failed(error: unknown): never {
  throw error;
}

async function readLedgerActions(path: string): Promise<string[]> {
  return (await Bun.file(path).text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line): { action: string } => JSON.parse(line))
    .map((entry) => entry.action);
}

function makeWorkspaces(home: string): void {
  Bun.spawnSync([
    "/bin/mkdir",
    "-p",
    `${home}/server-ws`,
    `${home}/agent-ws`,
    `${home}/checker-ws`,
    `${home}/builds-ws`,
  ]);
}

const DAEMON_ENV: Record<string, string> = {
  [HOLDER_ENV]: "on",
  [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};

test(
  "Gate 1a: cluster supervises holder PTY terminal, pipe-agent, pipe-tool, and shared service with reverse drainOrder and LIFO onExit",
  async () => {
    const place = await plainPlace("private");
    const { root, home } = place;
    const holder = await startRealHolder(root);
    const daemon = await bootPlainDaemon(place, DAEMON_ENV);
    const [checkerLedger, agentLedger, buildsLedger] = [
      `${home}/checker.jsonl`,
      `${home}/agent.jsonl`,
      `${home}/builds.jsonl`,
    ];
    try {
      makeWorkspaces(home);
      await Promise.all([
        Bun.write(checkerLedger, ""),
        Bun.write(agentLedger, ""),
        Bun.write(buildsLedger, ""),
      ]);
      await client(["init", "--program-root", root]);
      const fixture = buildGate1Fixture(home, checkerLedger, agentLedger, buildsLedger);
      const { drainOrder } = fixture.composedSpec;
      expect(drainOrder.indexOf("checker")).toBeLessThan(drainOrder.indexOf("agent"));
      expect(drainOrder.indexOf("agent")).toBeLessThan(drainOrder.indexOf("server"));

      const stepPlan = compileProgram(fixture.stepSource, fixture.stepObjective);
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const pool = new ServicePool(new Endpoints(store));
      const client2 = await pool.acquire("concurrent-client-2", fixture.builds, {
        signal: new AbortController().signal,
        deadline: Date.now() + LIMIT_MS,
      });

      using _host = programHost(store, root, { failed });
      const reply = await exchange(`${root}/workflows.sock`, {
        id: "cluster-run-1",
        token: daemon.token,
        action: "run",
        plan: stepPlan,
        objective: fixture.stepObjective,
        subject: "verify-build",
      });
      expect(reply).toMatchObject({ ok: true, reply: { cut: { phase: "closed", disposition: "success" } } });
      expect((await Bun.file(agentLedger).text()).trim().split("\n").filter(Boolean)).toHaveLength(1);
      expect(await readLedgerActions(checkerLedger)).toEqual(["checker.verify", "checker.closeChecker"]);
      expect(await readLedgerActions(buildsLedger)).toEqual(["builds.compile"]);
      expect(pool.isTicketActive("builds", "concurrent-client-2", client2.ticketId)).toBe(true);
      pool.release("builds", "concurrent-client-2", fixture.builds.capacity);
    } finally {
      await daemon.close();
      await holder.stop();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

test(
  "Gate 1b: holder PTY survives mid-flight daemon restart and reconciles once",
  async () => {
    const place = await plainPlace("private");
    const { root, home } = place;
    const holder = await startRealHolder(root);
    let daemon = await bootPlainDaemon(place, DAEMON_ENV);
    try {
      makeWorkspaces(home);
      const fixture = buildGate1Fixture(home, `${home}/c.jsonl`, `${home}/a.jsonl`, `${home}/b.jsonl`);
      const termSpec = {
        run: "restart-proof",
        capId: "server",
        key: crypto.randomUUID(),
        endpoint: fixture.terminal.endpoint,
        deadline: Date.now() + LIMIT_MS,
      };
      const { signal } = new AbortController();
      const liveTerm = await openTerminalEndpoint(root, termSpec, { signal });
      const req = {
        run: "restart-proof",
        operation: '["gate1",0,"read",0]',
        binding: liveTerm.binding,
        action: "server.readScreen",
        payload: JSON.stringify({ subject: "check", arguments: { expect: "SERVER_READY" } }),
        fingerprint: "fp-restart",
        inputVersion: 1,
        family: "readScreen",
      };
      const before = await terminalChecker(root, termSpec, { live: liveTerm, signal }).send(req);
      expect(before?.fields?.screen).toContain("SERVER_READY");

      await daemon.kill();
      daemon = await bootPlainDaemon(place, DAEMON_ENV);
      const reconnected = await openTerminalEndpoint(root, termSpec, { signal, existing: liveTerm });
      expect(reconnected.seat).toBe(liveTerm.seat);
      const after = await terminalChecker(root, termSpec, { live: reconnected, signal }).lookup(req);
      expect(after?.outcome).toBe("terminal.ok");
      expect(after?.fields?.pid).toBe(before?.fields?.pid);

      await retireTerminalEndpoint(root, reconnected, { cleanupMs: CLEANUP_MS, signal });
      const aliveAfter = await daemon.host.alive(reconnected.seat);
      expect(aliveAfter.ok && aliveAfter.value.isAlive).toBe(false);
    } finally {
      await daemon.close();
      await holder.stop();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

test("Gate 1c: scope.keyed replace-by-key supersedes epochs and archives late replies", () => {
  const fixture = buildGate1Fixture("/tmp", "/tmp/c.jsonl", "/tmp/a.jsonl");
  const keyedPlan = compileProgram(fixture.keyedSource, fixture.keyedObjective);
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  const binding = {
    launch: "k-sup",
    realm: { run: "sup-1", id: "gate1", revision: 1 },
    child: "gate1",
    generation: 1,
  };
  journal.admit(
    {
      run: "sup-1",
      binding,
      principal: "host",
      launchKey: "k-sup",
      plan: keyedPlan,
      objective: fixture.keyedObjective,
      input: "rev-1",
      version: 1,
    },
    Date.now(),
  );
  const c1 = journal.commit("sup-1", 0, {
    input: { kind: "keyed", scope: "rev", key: "rev-1", event: "rev.changed", payload: { rev: "rev-1" } },
    at: Date.now(),
  });
  expect(c1?.keyedScopes?.rev).toMatchObject({ activeKey: "rev-1", epoch: 1 });
  const c2 = journal.commit("sup-1", journal.read("sup-1").revision, {
    input: { kind: "keyed", scope: "rev", key: "rev-2", event: "rev.changed", payload: { rev: "rev-2" } },
    at: Date.now(),
  });
  expect(c2?.keyedScopes?.rev).toMatchObject({ activeKey: "rev-2", epoch: 2, supersededKeys: ["rev-1"] });
  const c3 = journal.commit("sup-1", journal.read("sup-1").revision, {
    input: { kind: "keyed", scope: "rev", key: "rev-1", event: "rev.changed", payload: { rev: "rev-1" } },
    at: Date.now(),
  });
  expect(c3?.keyedScopes?.rev?.activeKey).toBe("rev-2");
  expect(c3?.archivedReplies).toHaveLength(1);
});
