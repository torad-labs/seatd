import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { verified } from "../src/control/commands.service.ts";
import { planOf, WAIT } from "../src/run/_fixtures.ts";
import { advance, resolveCase } from "../src/run/advance.machine.ts";
import { Coordinator } from "../src/run/coordinator.service.ts";
import { newRun } from "../src/run/graph.machine.ts";
import type { Graph } from "../src/run/graph.types.ts";
import { answerPrompt } from "../src/run/prompt.policy.ts";
import { type Interruption, interruptDispatch } from "./_managed-reply-gap.ts";

const LIMIT_MS = 30_000;
const TICK_MS = 25;
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PEER = `${import.meta.dir}/_journal-peer.ts`;
const CHECK = [
  "const {inputs}=JSON.parse(await Bun.stdin.text());",
  'const ok = inputs[0] === "proof";',
  'const result = { outcome: "accepted", output: { ok } };',
  "await Bun.stdout.write(JSON.stringify(result));",
].join("\n");

function planAt(cwd: string): WorkflowPlan {
  const plan = planOf({
    work: {
      ...WAIT,
      kind: "agent",
      session: "worker",
      prompt: "proof",
      result: { prompt: "string" },
      deadlineMs: LIMIT_MS,
      edges: [{ outcome: "accepted", target: "follow" }],
    },
    follow: {
      ...WAIT,
      kind: "agent",
      session: "worker",
      prompt: "resume",
      result: { prompt: "string" },
      deadlineMs: LIMIT_MS,
      edges: [{ outcome: "accepted", target: "check" }],
    },
    check: {
      ...WAIT,
      kind: "activity",
      deadlineMs: LIMIT_MS,
      outcomes: ["accepted"],
      artifact: { code: CHECK, sha256: Bun.CryptoHasher.hash("sha256", CHECK, "hex") },
      reads: [{ node: "follow", field: "prompt" }],
      result: { ok: "boolean" },
      edges: [{ outcome: "accepted", target: "gate" }],
    },
    gate: {
      ...WAIT,
      kind: "human",
      role: "reviewer",
      deadlineMs: LIMIT_MS,
      result: { approved: "boolean" },
      protects: [
        { node: "check", field: "ok" },
        { node: "work", field: "$pipeFacts" },
      ],
      edges: [
        { outcome: "approved", target: "done" },
        { outcome: "rejected", target: "stop" },
      ],
    },
    stop: { kind: "abort", result: {}, requires: [], reads: [], edges: [] },
  });
  return verified({
    ...plan,
    translator: { facts: ["turnOpened"] },
    sessions: {
      worker: {
        adapter: "acp",
        workspace: "isolated",
        cwd,
        argv: [process.execPath, PEER, JSON.stringify({ prompt: "proof" }), "permission"],
        interfaces: ["conversation@1", "prompt@1"],
        actions: ["input", "permission"],
      },
    },
  });
}

async function runToGate(
  root: string,
  cwd: string,
  restart: () => Promise<void>,
): Promise<{ run: Graph; gaps: Interruption[] }> {
  using directory = replayDirectory();
  const path = `${directory.path}/workflows.sqlite`;
  const reached = Promise.withResolvers<Graph>();
  const at = Date.now();
  const graph = newRun(planAt(cwd), { id: "managed", at });
  advance(graph, at);
  {
    using store = new WorkflowStore(path);
    store.create(graph);
  }
  const gaps = await interruptDispatch(directory.path, root, { runId: graph.id });
  // Reopen after every durable step. Neither an old connection nor a pending
  // promise in a coordinator can supply the result after this boundary.
  const drive = async (): Promise<void> => {
    using store = new WorkflowStore(path);
    const executor = new Coordinator(store, root);
    executor.tick();
    await Promise.all(executor.tasks);
    const run = store.read(graph.id);
    const prompt = run.effects[0]?.proof.prompts.find((p) => p.answer === undefined);
    if (prompt !== undefined) {
      await restart();
      const options = { actor: { kind: "host" }, at: Date.now(), answer: { decision: "allow" } } as const;
      store.update(run.id, (live) => answerPrompt(live, prompt.id, options));
    }
    await executor.stop();
    const failure = store.read(graph.id).effects.find((effect) => effect.fault !== undefined)?.fault;
    if (failure !== undefined) {
      throw new Error(failure);
    }
    if (run.cases.length > 0 && run.effects.every((e) => e.cleanup !== "required")) {
      reached.resolve(run);
    } else if (Date.now() - at >= LIMIT_MS) {
      throw new Error(`stalled: ${run.effects.map((effect) => effect.reason ?? effect.state).join(", ")}`);
    } else {
      setTimeout(launch, TICK_MS);
    }
  };
  function launch(): void {
    void drive().catch((error: unknown) => reached.reject(error));
  }
  launch();
  return { run: await reached.promise, gaps };
}

test(
  "managed ACP, archive and approval survive SIGKILL before launch, assignment and input replies",
  async () => {
    const place = await plainPlace("private");
    const settings = {
      [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
    };
    let daemon = await bootPlainDaemon(place, settings);
    const restart = async (): Promise<void> => {
      await daemon.kill();
      daemon = await bootPlainDaemon(place, settings);
    };
    try {
      const { run, gaps } = await runToGate(place.root, place.home, restart);
      const pending = { accepted: 0, effects: 1, state: "fenced" };
      expect(gaps).toEqual([
        { ...pending, gap: "launch", isLaunched: false, isAssigned: false },
        { ...pending, gap: "assign", isLaunched: true, isAssigned: false },
        { ...pending, gap: "action", isLaunched: true, isAssigned: true },
      ]);
      expect(run.effects[0]?.episode).not.toBe(run.effects[0]?.origin);
      const facts = run.effects[0]?.facts;
      expect(facts?.map((event) => event.fact)).toEqual([
        "turnOpened",
        "promptOpened",
        "promptSettled",
        "turnEnded",
      ]);
      expect(run.cases[0]?.inputs[1]).toEqual(facts);
      const permission = run.effects[0]?.proof.prompts[0];
      expect(permission).toMatchObject({ outcome: "allowed", answer: { decision: "allow" } });
      expect(() =>
        answerPrompt(run, permission?.id ?? "", {
          actor: { kind: "host" },
          at: Date.now(),
          answer: { decision: "deny" },
        }),
      ).toThrow("not open");
      expect(run.cases.map((entry) => entry.reason)).toEqual(["approval"]);
      expect(run.accepted.map((result) => result.node)).toEqual(["work", "follow", "check"]);
      expect(run.accepted.at(-1)?.output.ok).toBe(true);
      const [gate] = run.cases;
      if (gate === undefined) {
        throw new Error("missing approval");
      }
      resolveCase(run, gate.id, {
        actor: { kind: "role", role: "reviewer" },
        result: { outcome: "approved", output: { approved: true } },
        at: Date.now(),
      });
      expect(run.status).toBe("end");
      const workers = run.effects.filter((e) => e.kind === "agent");
      expect(workers).toHaveLength(2);
      expect(workers[1]?.workspace).toBe(workers[0]?.workspace);
      expect(workers[1]?.source).not.toBe(workers[0]?.source);
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS * 2,
);
