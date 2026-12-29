import { expect, test } from "bun:test";
import { PROGRAM_PREFACE } from "@seatd/protocol/limits";
import { connectPrograms } from "./program-client.service.ts";
import type { ProgramJsonObject } from "./program-client.types.ts";
import { ProgramClientError } from "./program-exchange.adapter.ts";
import {
  encodeProgramMessage,
  MAX_PROGRAM_FRAME_BYTES,
  ProgramMessageReader,
} from "./program-frames.policy.ts";

const ID_SLICE = 12;
const EXTRA_PLAN_BYTES = 10_000;
const SHORT_TIMEOUT_MS = 40;
const LONG_TIMEOUT_MS = 5000;
const ABORT_DELAY_MS = 20;
const EXPECTED_CALL_COUNT = 17;
const EXPECTED_BATCH_CALLS = 16;
const DELTA_PAGE_LIMIT = 2;
const FINAL_DELTA_THROUGH = 3;

interface FakeWorkflowServer {
  readonly socketPath: string;
  readonly requests: ProgramJsonObject[];
  stop(): Promise<void>;
}

type ServerResponder = (request: ProgramJsonObject) => ProgramJsonObject | "disconnect" | "hang";

function isRecord(value: unknown): value is ProgramJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeAll(socket: Bun.Socket, bytes: Uint8Array): void {
  let pending = bytes;
  while (pending.byteLength > 0) {
    const written = socket.write(pending);
    if (written <= 0) {
      socket.terminate();
      return;
    }
    pending = pending.subarray(written);
  }
}

function startFakeWorkflowServer(responder: ServerResponder): FakeWorkflowServer {
  const socketPath = `/tmp/seatd-wf-client-${crypto.randomUUID().slice(0, ID_SLICE)}.sock`;
  const requests: ProgramJsonObject[] = [];
  const selected = new WeakSet<Bun.Socket>();
  const readers = new Map<Bun.Socket, ProgramMessageReader>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(socket: Bun.Socket): void {
        readers.set(socket, new ProgramMessageReader());
      },
      data(socket: Bun.Socket, bytes: Uint8Array): void {
        const reader = readers.get(socket);
        let chunk = bytes;
        if (!selected.has(socket)) {
          if (bytes[0] !== PROGRAM_PREFACE) {
            socket.terminate();
            return;
          }
          selected.add(socket);
          chunk = bytes.subarray(1);
        }
        const message = reader?.read(chunk);
        if (!isRecord(message)) {
          return;
        }
        requests.push(message);
        const result = responder(message);
        if (result === "disconnect") {
          socket.terminate();
          return;
        }
        if (result === "hang") {
          return;
        }
        writeAll(socket, encodeProgramMessage(result));
        socket.end();
      },
      close(socket: Bun.Socket): void {
        readers.delete(socket);
      },
      error(socket: Bun.Socket): void {
        readers.delete(socket);
        socket.terminate();
      },
    },
  });
  return {
    socketPath,
    requests,
    async stop(): Promise<void> {
      server.stop(true);
      try {
        await Bun.file(socketPath).unlink();
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    },
  };
}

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
    const client = connectPrograms(server.socketPath, () => ({ token: "host-secret", role: "reviewer" }));
    const hugePlan = { version: 2, blob: "p".repeat(MAX_PROGRAM_FRAME_BYTES + EXTRA_PLAN_BYTES) };
    expect(
      await client.run({ id: "run-1", plan: hugePlan, objective: { name: "check" }, subject: "s1" }),
    ).toEqual({
      echoedAction: "run",
      id: "run-1",
      role: "reviewer",
    });
    const results = await Promise.all([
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
    expect(results.length).toBe(EXPECTED_BATCH_CALLS);
    expect(server.requests.length).toBe(EXPECTED_CALL_COUNT + 1);
  } finally {
    await server.stop();
  }
});

test("streams cursor-paged deltas and acknowledges each page when shouldAck is enabled", async () => {
  const pages: Record<number, { deltas: ProgramJsonObject[]; through: number; head: number }> = {
    0: {
      deltas: [
        { seq: 1, sign: 1, key: "a" },
        { seq: 2, sign: 1, key: "b" },
      ],
      through: 2,
      head: FINAL_DELTA_THROUGH,
    },
    2: { deltas: [{ seq: 3, sign: -1, key: "a" }], through: 3, head: FINAL_DELTA_THROUGH },
  };
  const acked: number[] = [];
  const server = startFakeWorkflowServer((request) => {
    if (request.action === "deltas") {
      const after = Number(request.after ?? 0);
      return { ok: true, reply: pages[after] ?? { deltas: [], through: after, head: after } };
    }
    if (request.action === "ack") {
      acked.push(Number(request.through));
      return { ok: true, reply: { acknowledged: request.through } };
    }
    return { ok: false, message: "unexpected action" };
  });
  try {
    const client = connectPrograms(server.socketPath, { token: "tok" });
    const received: ProgramJsonObject[] = [];
    for await (const page of client.streamDeltas(
      { id: "run-2", subscriber: "signals", revision: 1 },
      { limit: DELTA_PAGE_LIMIT, shouldAck: true },
    )) {
      received.push(...page.deltas);
    }
    expect(received).toEqual([
      { seq: 1, sign: 1, key: "a" },
      { seq: 2, sign: 1, key: "b" },
      { seq: 3, sign: -1, key: "a" },
    ]);
    expect(acked).toEqual([DELTA_PAGE_LIMIT, FINAL_DELTA_THROUGH]);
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
  } finally {
    await server.stop();
  }
});

test("a retention gap is visible and prevents automatic acknowledgment past missing evidence", async () => {
  let acknowledged = 0;
  const server = startFakeWorkflowServer((request) => {
    if (request.action === "ack") {
      acknowledged = Number(request.through);
    }
    return { ok: true, reply: { gap: { from: 1, through: 2 }, through: 3, head: 3, deltas: [{ seq: 3 }] } };
  });
  try {
    const client = connectPrograms(server.socketPath, { token: "tok" });
    const pages = await Array.fromAsync(
      client.streamDeltas({ id: "scope", subscriber: "audit", revision: 1 }, { shouldAck: true }),
    );
    expect(pages).toMatchObject([{ gaps: [{ from: 1, through: 2 }], through: 3 }]);
    expect(acknowledged).toBe(0);
  } finally {
    await server.stop();
  }
});

test("a page whose changes the reader may not see is passed, and paging goes on to the head", async () => {
  const visible = 2;
  const head = 5;
  const acked: number[] = [];
  const server = startFakeWorkflowServer((request) => {
    if (request.action === "ack") {
      acked.push(Number(request.through));
      return { ok: true, reply: { acknowledged: request.through } };
    }
    const after = Number(request.after);
    const through = Math.min(head, after + Number(request.limit));
    const deltas: ProgramJsonObject[] = [];
    if (after < head && through === head) {
      deltas.push({ seq: visible, sign: 1 });
    }
    return { ok: true, reply: { deltas, through, head } };
  });
  try {
    const client = connectPrograms(server.socketPath, { token: "tok" });
    const pages = await Array.fromAsync(
      client.streamDeltas(
        { id: "scope", subscriber: "audit", revision: 1 },
        { limit: DELTA_PAGE_LIMIT, shouldAck: true },
      ),
    );
    expect(pages.map((page) => page.deltas.length)).toEqual([0, 0, 1]);
    expect(acked).toEqual(pages.map((page) => page.through));
    expect(acked.at(-1)).toBe(head);
  } finally {
    await server.stop();
  }
});
