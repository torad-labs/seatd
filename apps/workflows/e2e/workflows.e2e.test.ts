import { expect, test } from "bun:test";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { respond } from "../src/control/commands.service.ts";
import { exchange, serve } from "../src/control/socket.adapter.ts";
import { MAX_PLAN_BYTES } from "../src/control/workflow-frames.policy.ts";
import { planOf, WAIT } from "../src/run/_fixtures.ts";
import { Coordinator } from "../src/run/coordinator.service.ts";

const LIMIT_MS = 30_000;
const AFTER_AUTH_MS = 6000;

test(
  "an authenticated case wake may cross the socket authentication deadline",
  async () => {
    const place = await plainPlace("private");
    const daemon = await bootPlainDaemon(place);
    const { root } = place;
    const path = `${root}/workflows.sock`;
    try {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const executor = new Coordinator(store, root);
      using _server = serve(path, (request, authenticated) => respond(executor, request, authenticated));
      const proof = { token: daemon.token, id: "waiting" };
      expect(await exchange(path, { ...proof, action: "run", plan: gatedPlan() })).toMatchObject({
        ok: true,
      });
      const wake = exchange(path, { ...proof, action: "case-event", cursor: 1 });
      const cancel = Bun.sleep(AFTER_AUTH_MS).then(() => exchange(path, { ...proof, action: "cancel" }));
      const [reply] = await Promise.all([wake, cancel]);
      expect(reply).toMatchObject({ ok: true, reply: { cursor: 1, status: "cancelled" } });
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);
const LARGE = 150_000;
/** More than one frame of the wire holds, as a plan with several programs does. */
const PROGRAM_PADDING = 600_000;
const CLIENT = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));

async function asClient(root: string, ...args: string[]): Promise<number> {
  return await Bun.spawn([process.execPath, CLIENT, "client", ...args], {
    env: Object.fromEntries([["SEATD_ROOT", root]]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
}
const ARTIFACT = [
  "const { inputs } = JSON.parse(await Bun.stdin.text());",
  'const response = { outcome: "accepted", output: { ok: inputs[0] === true } };',
  "await Bun.stdout.write(JSON.stringify(response));",
].join("\n");

function authorityResults(root: string, id: string): Promise<number[]> {
  return Promise.all([
    asClient(root, "show", id, `--root=${root}`),
    asClient(root, "cancel", id, `--root=${root}/other`),
    asClient(root, "cancel", id, "--role=unconfigured"),
    asClient(root, "cancel", id, "--rooot=other"),
  ]);
}

function gatedPlan(): WorkflowPlan {
  const artifact = { code: ARTIFACT, sha256: Bun.CryptoHasher.hash("sha256", ARTIFACT, "hex") };
  return planOf({
    work: {
      ...WAIT,
      kind: "human",
      role: "reviewer",
      deadlineMs: LIMIT_MS,
      protects: [],
      result: { ready: "boolean" },
      edges: [{ outcome: "accepted", target: "check" }],
    },
    check: {
      ...WAIT,
      kind: "activity",
      deadlineMs: LIMIT_MS,
      artifact,
      outcomes: ["accepted"],
      reads: [{ node: "work", field: "ready" }],
      result: { ok: "boolean" },
      edges: [{ outcome: "accepted", target: "approval" }],
    },
    approval: {
      ...WAIT,
      kind: "human",
      role: "reviewer",
      deadlineMs: LIMIT_MS,
      protects: [{ node: "check", field: "ok" }],
      result: { approved: "boolean" },
      edges: [
        { outcome: "approved", target: "done" },
        { outcome: "rejected", target: "declined" },
      ],
    },
    declined: { kind: "abort", result: {}, reads: [], edges: [], requires: [] },
  });
}

test(
  "a live daemon, workflow socket and isolated checker survive rotation without accepting an old token",
  async () => {
    const place = await plainPlace("private");
    let daemon = await bootPlainDaemon(place);
    const { root } = place;
    const path = `${root}/workflows.sock`;
    try {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const executor = new Coordinator(store, root);
      using _server = serve(path, (request, authenticated) => respond(executor, request, authenticated));
      const id = "vertical";
      const { token } = daemon;
      const start = await exchange(path, { action: "run", token, id, plan: gatedPlan() });
      expect(start).toMatchObject({ ok: true, reply: { status: "running" } });
      expect(await authorityResults(root, id)).toEqual([0, 1, 1, 1]);
      const first = await exchange(path, {
        action: "resolve",
        token,
        id,
        caseId: "0:0",
        answer: { ready: true },
      });
      expect(first).toMatchObject({ ok: true });
      executor.tick();
      await Promise.all(executor.tasks);
      const run = store.read(id);
      expect(run.accepted.at(-1)).toMatchObject({ node: "check", output: { ok: true } });
      await daemon.close();
      daemon = await bootPlainDaemon(place);
      expect(await exchange(path, { action: "show", token, id })).toMatchObject({ ok: false });
      const migration = {
        token: daemon.token,
        id,
        action: "migrate",
        digest: run.digest,
        plan: { ...gatedPlan(), name: "revised" },
      };
      expect(await exchange(path, migration)).toMatchObject({ ok: true });
      expect(await exchange(path, { ...migration, plan: gatedPlan() })).toMatchObject({ ok: false });
      const answer = {
        action: "resolve",
        token: daemon.token,
        id,
        caseId: "2:1",
        answer: { approved: false },
      };
      expect(await exchange(path, answer)).toMatchObject({ ok: true, reply: { status: "abort" } });
      expect(await exchange(path, answer)).toMatchObject({ ok: false });
      await executor.stop();
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

test(
  "a plan and protected results larger than a frame survive run, show and a committed cancellation without oversize frames",
  async () => {
    const place = await plainPlace("private");
    const daemon = await bootPlainDaemon(place);
    const { root } = place;
    const path = `${root}/workflows.sock`;
    try {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const executor = new Coordinator(store, root);
      using _server = serve(path, (payload, authenticated) => respond(executor, payload, authenticated));
      const proof = { id: "large", token: daemon.token };
      const code = `await Bun.write(Bun.stdout, JSON.stringify({outcome:"accepted", output:{ok:"x".repeat(${LARGE})}}));
//${"-".repeat(PROGRAM_PADDING)}`;
      const gate = Object.values(gatedPlan().nodes).find(
        (node) => node.kind === "human" && node.protects.length > 0,
      );
      if (gate?.kind !== "human") {
        throw new Error("missing gate");
      }
      const plan = planOf({
        work: {
          ...WAIT,
          kind: "activity",
          deadlineMs: LIMIT_MS,
          outcomes: ["accepted"],
          artifact: { code, sha256: Bun.CryptoHasher.hash("sha256", code, "hex") },
          result: { ok: "string" },
          edges: [{ outcome: "accepted", target: "approval" }],
        },
        approval: { ...gate, protects: [{ node: "work", field: "ok" }] },
        declined: { kind: "abort", result: {}, reads: [], edges: [], requires: [] },
      });
      // The client refuses this one itself; whoever writes to the socket is told the same.
      const spare = MAX_PLAN_BYTES - JSON.stringify(plan).length;
      const over = { ...plan, name: `${plan.name}${"n".repeat(spare + 1)}` };
      expect(await exchange(path, { action: "run", ...proof, plan: over })).toMatchObject({
        ok: false,
        message: expect.stringContaining(`a run takes at most ${MAX_PLAN_BYTES}`),
      });
      expect(await exchange(path, { action: "run", ...proof, plan })).toMatchObject({ ok: true });
      executor.tick();
      await Promise.all(executor.tasks);
      const value = "x".repeat(LARGE);
      expect(await exchange(path, { action: "show", ...proof })).toMatchObject({
        ok: true,
        reply: { cases: [{ inputs: [value] }], accepted: [{ output: { ok: value } }] },
      });
      expect(await exchange(path, { action: "cancel", ...proof })).toMatchObject({
        ok: true,
        reply: { status: "cancelled" },
      });
      await executor.stop();
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);
