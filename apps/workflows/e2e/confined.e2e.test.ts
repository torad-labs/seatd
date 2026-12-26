import { expect, test } from "bun:test";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { readFrames } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { Broker } from "../src/adapters/sqlite/broker.sqlite.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { ECHO } from "../src/run/_guest.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { command } from "../src/run/managed.adapter.ts";
import type { Cut, Request } from "../src/run/reactions.policy.ts";
import { fixture, send, TIMEOUT_MS, writer } from "./_batch.ts";
import { limit } from "./_batch-peer.ts";
import { importing, PROBE, SPIN, submission } from "./_confined.ts";

const CONFINED_VERSION = 6;

type Answer = { ok: true; reply?: { cut?: Cut } } | { ok: false; reply?: { cut?: Cut }; message: string };

function state(broker: Broker, id: string): unknown {
  const status = broker.status(id);
  if (status !== null && typeof status === "object" && "state" in status) {
    return status.state;
  }
}

async function diagnostic(daemon: PlainDaemon, id: string, result: unknown): Promise<never> {
  const { root } = daemon.place;
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const row = new Endpoints(store).read(id);
  const launch = row && (await command(root, { op: "inspect", launchKey: row.key }));
  throw new Error(JSON.stringify({ id, result, fault: row?.fault, launch }));
}

interface Accepted {
  cut: Cut;
  request: Request;
  key: string;
}

async function accepted(
  daemon: PlainDaemon,
  id: string,
  start: ReturnType<typeof submission>,
): Promise<Accepted> {
  const result: Answer = JSON.parse(JSON.stringify(await send(daemon, { id, ...start })));
  const cut = result.reply?.cut;
  if (!(result.ok && cut?.disposition === "success" && cut.receipt)) {
    return diagnostic(daemon, id, result);
  }
  const { request } = cut.receipt;
  const key = Bun.CryptoHasher.hash("sha256", JSON.stringify([id, request.operation]), "hex");
  return { cut, request, key };
}

test(
  "a confined transform commits the exact UTF-8 artifact and replays the same operation after restart",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root } = daemon.place;
    const id = "echo";
    const subject = ["résumé", "<untrusted>"].join("\n");
    let original: Cut;
    let shown: unknown;
    {
      using _writer = writer(root);
      const start = submission(ECHO, subject);
      expect(start.plan.version).toBe(CONFINED_VERSION);
      const { cut, request, key } = await accepted(daemon, id, start);
      expect(cut.receipt).toEqual({ request, application: `artifact:${key}`, outcome: "check.passed" });
      expect(request).toMatchObject({ run: id, action: "transform" });
      original = cut;
      shown = await send(daemon, { id, action: "show" });
      const digest = Bun.CryptoHasher.hash("sha256", subject, "hex");
      expect(shown).toMatchObject({
        ok: true,
        reply: { endpoint: { settled: true }, artifact: { id: key, content: subject, digest }, cut },
      });
    }
    using _writer = writer(root);
    expect(await send(daemon, { id, ...submission(ECHO, subject) })).toEqual({
      ok: true,
      reply: { cut: original },
    });
    expect(await send(daemon, { id, action: "replay" })).toEqual({ ok: true, reply: original });
    expect(await send(daemon, { id, ...submission(ECHO, "other") })).toMatchObject({ ok: false });
    expect(await send(daemon, { id, action: "show" })).toEqual(shown);
  },
  TIMEOUT_MS,
);

test(
  "the guest sees the subject and a zero-filled page, not the host token, files or request envelope",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root, home } = daemon.place;
    const path = `${home}/private.txt`;
    const secret = crypto.randomUUID();
    await Bun.write(path, secret);
    using _writer = writer(root);
    const subject = `${path}\n${root}/host.token`;
    const id = "probe";
    const start = submission(PROBE, subject);
    expect(start.plan.version).toBe(CONFINED_VERSION);
    const { cut, request, key } = await accepted(daemon, id, start);
    expect(cut.receipt).toEqual({ request, application: `artifact:${key}`, outcome: "check.passed" });
    expect(request).toMatchObject({ run: id, action: "transform" });
    const content = `!${subject.slice(1)}`;
    const digest = Bun.CryptoHasher.hash("sha256", content, "hex");
    expect(await send(daemon, { id, action: "show" })).toMatchObject({
      ok: true,
      reply: { endpoint: { settled: true }, artifact: { id: key, content, digest }, cut },
    });
    expect(await Bun.file(path).text()).toBe(secret);
    expect((await Bun.file(`${root}/host.token`).text()).trim()).toBe(daemon.token);
  },
  TIMEOUT_MS,
);

test(
  "WASI and host service imports are refused before the broker grants a request",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root } = daemon.place;
    using _writer = writer(root);
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const broker = new Broker(store.db);
    const start = submission(ECHO, "pinned");
    const other = submission(PROBE, "pinned");
    expect(await send(daemon, { ...start, id: "mismatch", objective: other.objective })).toMatchObject({
      ok: false,
    });
    expect(new Endpoints(store).read("mismatch")).toBeUndefined();
    const cases = [
      { id: "files", bytes: importing("wasi_snapshot_preview1", "path_open") },
      { id: "environment", bytes: importing("wasi_snapshot_preview1", "environ_get") },
      { id: "service", bytes: importing("seatd", "launch") },
    ];
    for (const { id, bytes } of cases) {
      expect(WebAssembly.validate(new Uint8Array(bytes))).toBe(true);
      const result: Answer = JSON.parse(JSON.stringify(await send(daemon, { id, ...submission(bytes, id) })));
      expect(result.reply?.cut?.disposition).not.toBe("success");
      const row = new Endpoints(store).read(id);
      if (!row) {
        return diagnostic(daemon, id, result);
      }
      const launch = await command(root, { op: "inspect", launchKey: row.key });
      const grant = state(broker, id);
      if (!(grant === "pending" || grant === "revoked")) {
        throw new Error(JSON.stringify({ result, launch, grant }));
      }
      expect(result.ok && !result.reply?.cut).toBe(false);
      const shown = await send(daemon, { id, action: "show" });
      expect(shown).toMatchObject({ ok: true });
      expect(shown).not.toHaveProperty("reply.artifact");
    }
  },
  TIMEOUT_MS,
);

async function claimed(
  daemon: PlainDaemon,
  broker: Broker,
  id: string,
  pending: Promise<unknown>,
): Promise<void> {
  const controller = new AbortController();
  const { root } = daemon.place;
  const budget = { ...limit(), signal: controller.signal };
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const rows = new Endpoints(store);
  const waiting = changed(root, budget, () => {
    const row = rows.read(id);
    if (row?.live) {
      return Promise.resolve(row);
    }
    return Promise.resolve(undefined);
  }).then(async (row) => {
    const launch = await command(root, { op: "inspect", launchKey: row.key });
    return changed(launch.directory, budget, async () => {
      const frames = await readFrames(launch.directory, 0);
      if (
        frames.some(({ frame }) => frame.kind === "fact" && frame.fact === "claimed") &&
        state(broker, id) === "claimed"
      ) {
        return true;
      }
    });
  });
  try {
    const first = await Promise.race([waiting, pending]);
    if (first !== true) {
      return diagnostic(daemon, id, first);
    }
  } finally {
    controller.abort();
  }
}

test(
  "cancellation quarantines an in-flight operation and the same key cannot publish after retirement",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root } = daemon.place;
    const id = "spinning";
    const start = { id, ...submission(SPIN, "data") };
    const cancelled = { phase: "closed", invalidated: "cancelled" };
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const broker = new Broker(store.db);
    {
      using _writer = writer(root);
      const pending = send(daemon, start);
      await claimed(daemon, broker, id, pending);
      expect(await send(daemon, { id, action: "cancel" })).toMatchObject({
        ok: true,
        reply: { cut: cancelled },
      });
      await pending;
    }
    const row = new Endpoints(store).read(id);
    if (!row) {
      throw new Error("Missing cancelled endpoint");
    }
    const launch = await command(root, { op: "inspect", launchKey: row.key });
    expect(launch.status).toBe("settled");
    using _writer = writer(root);
    expect(await send(daemon, start)).toMatchObject({ ok: true, reply: { cut: cancelled } });
    expect(broker.status(id)).toMatchObject({ state: "quarantined", revoked: 1 });
    const shown = await send(daemon, { id, action: "show" });
    expect(shown).toMatchObject({ ok: true, reply: { cut: cancelled } });
    expect(shown).not.toHaveProperty("reply.artifact");
  },
  TIMEOUT_MS,
);
