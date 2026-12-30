import { expect, test } from "bun:test";
import { startFakeWorkflowServer } from "./_fake-program-server.ts";
import { connectPrograms } from "./program-client.service.ts";
import { ProgramClientError } from "./program-exchange.adapter.ts";
import { MAX_PROGRAM_FRAME_BYTES } from "./program-frames.policy.ts";

const EXTRA_PLAN_BYTES = 10_000;
const SHORT_TIMEOUT_MS = 40;
const LONG_TIMEOUT_MS = 5000;
const ABORT_DELAY_MS = 20;
const EXPECTED_CALL_COUNT = 17;

test("frames, authenticates, covers all workflow operations, and handles large chunked plans", async () => {
  const server = startFakeWorkflowServer((request) => {
    if (request.token !== "host-secret") {
      return { ok: false, message: "unauthorized token" };
    }
    return {
      ok: true,
      reply: { echoedAction: request.action, id: request.id ?? null, role: request.role ?? null },
    };
  });
  try {
    const client = connectPrograms(server.socketPath, { token: "host-secret", role: "reviewer" });
    const hugePlan = { version: 2, blob: "p".repeat(MAX_PROGRAM_FRAME_BYTES + EXTRA_PLAN_BYTES) };
    expect(
      await client.run({ id: "run-1", plan: hugePlan, objective: { name: "check" }, subject: "s1" }),
    ).toEqual({
      echoedAction: "run",
      id: "run-1",
      role: "reviewer",
    });
    await Promise.all([
      client.batch({ id: "b-1", plan: { v: 2 }, objective: { o: 1 }, batch: { slots: [] } }),
      client.observe({ id: "run-1", observation: { fact: "ok" }, slotId: "s-1" }),
      client.answer({
        id: "run-1",
        receipt: { outcome: "applied" },
        operation: "op-1",
        requestDigest: "abc",
      }),
      client.recover({ id: "run-1" }),
      client.show({ id: "run-1", slotId: "s-1" }),
      client.list(),
      client.cancel({ id: "run-1" }),
      client.replay({ id: "run-1" }),
      client.menu({ id: "run-1" }),
      client.select({ id: "run-1", selection: { option: "approve" } }),
      client.decisions({ id: "run-1" }),
      client.subscribe({ id: "run-1", profile: { subscriber: "sub-1" } }),
      client.annotate({ id: "run-1", record: { key: "k", value: 1 } }),
      client.ack({ id: "run-1", subscriber: "sub-1", revision: 1, through: 5 }),
      client.revoke({ id: "run-1", subscriber: "sub-1", revision: 1 }),
      client.awakeable({
        id: "run-1",
        awakeableId: "awk-1",
        payload: { artifact: "dist.tgz" },
        callbackToken: "cb",
      }),
    ]);
    const hostClient = connectPrograms(server.socketPath, { token: "host-secret" });
    expect(await hostClient.call("list", { role: "forged-role", token: "forged-tok" })).toEqual({
      echoedAction: "list",
      id: null,
      role: null,
    });
    expect(server.requests.length).toBe(EXPECTED_CALL_COUNT + 1);
  } finally {
    await server.stop();
  }
});

test("surfaces refusals, disconnects, timeouts, and AbortSignal cancellations cleanly", async () => {
  const server = startFakeWorkflowServer((request) => {
    if (request.action === "cancel") {
      return { ok: false, message: "run already closed" };
    }
    if (request.action === "show") {
      return "disconnect";
    }
    return "hang";
  });
  try {
    const client = connectPrograms(server.socketPath, { token: "tok" });
    await expect(client.cancel({ id: "r1" })).rejects.toMatchObject({
      name: "ProgramClientError",
      code: "refused",
      message: "run already closed",
    });
    await expect(client.show({ id: "r1" })).rejects.toMatchObject({
      name: "ProgramClientError",
      code: "disconnected",
    });
    await expect(client.list({ timeoutMs: SHORT_TIMEOUT_MS })).rejects.toMatchObject({
      name: "ProgramClientError",
      code: "timeout",
    });
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(client.list({ signal: preAborted.signal })).rejects.toMatchObject({
      name: "ProgramClientError",
      code: "aborted",
    });
    const inFlight = new AbortController();
    const pending = client.list({ signal: inFlight.signal, timeoutMs: LONG_TIMEOUT_MS });
    setTimeout(() => inFlight.abort(), ABORT_DELAY_MS);
    await expect(pending).rejects.toBeInstanceOf(ProgramClientError);
    await expect(pending).rejects.toMatchObject({ code: "aborted" });

    const runAbort = new AbortController();
    const longRunError = client
      .run({ id: "long-1", plan: { version: 2 }, subject: "s" }, { signal: runAbort.signal })
      .catch((error: unknown) => error);
    const triggerAbort = new AbortController();
    const longTriggerError = client
      .call("trigger", { id: "long-1", port: "p", trigger: "t", epoch: 1 }, { signal: triggerAbort.signal })
      .catch((error: unknown) => error);
    await Bun.sleep(SHORT_TIMEOUT_MS * 2);
    runAbort.abort();
    triggerAbort.abort();
    expect(await longRunError).toMatchObject({ name: "ProgramClientError", code: "aborted" });
    expect(await longTriggerError).toMatchObject({ name: "ProgramClientError", code: "aborted" });
    await expect(
      client.run({ id: "timed-1", plan: { version: 2 }, subject: "s" }, { timeoutMs: SHORT_TIMEOUT_MS }),
    ).rejects.toMatchObject({ code: "timeout" });
  } finally {
    await server.stop();
  }
});

test("a retention gap is visible in the page the client reads", async () => {
  const server = startFakeWorkflowServer(() => ({
    ok: true,
    reply: { gap: { from: 1, through: 2 }, through: 3, head: 3, deltas: [{ seq: 3 }] },
  }));
  try {
    const client = connectPrograms(server.socketPath, { token: "tok" });
    const page = await client.deltas({ id: "scope", subscriber: "audit", revision: 1, after: 0, limit: 2 });
    expect(page).toMatchObject({ gaps: [{ from: 1, through: 2 }], through: 3 });
  } finally {
    await server.stop();
  }
});
