import { expect, setSystemTime, test } from "bun:test";
import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY, MANAGED_LAUNCH_SCOPED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { publish, replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { HOST_TOKEN, standIn } from "./_daemon-stand-in.ts";
import { openEndpoint, retireEndpoint, type Spec } from "./endpoint.adapter.ts";

const SEAT_LENGTH = 16;
// Lost-reply cases need time for several socket handshakes under parallel CI.
// The stalled-peer cases below use their own short deadline.
const LIMIT_MS = 15_000;

function specification(root: string): Spec {
  return {
    run: "run",
    key: crypto.randomUUID(),
    deadline: Date.now() + LIMIT_MS,
    endpoint: {
      template: { id: "worker", argv: ["worker"], cwd: root, workspace: "shared", adapter: "test" },
      actions: ["write"],
      catalog: { adapter: "test", revision: "1" },
      cleanupMs: LIMIT_MS,
    },
  };
}

test("cleanup fences an interrupted reservation even when no launch was registered", async () => {
  using directory = replayDirectory();
  let released = false;
  const advertised = [...Object.values(MANAGED_CAPABILITY), MANAGED_LAUNCH_SCOPED_CAPABILITY];
  using _daemon = standIn(directory.path, advertised, {
    reserve: ({ bundle = "", ids = [] }: JsonObject) => ({
      ok: true,
      result: { bundle, ids, released },
    }),
    release: ({ bundle = "" }: JsonObject) => {
      released = true;
      return { ok: true, result: { bundle, ids: ["slot"], released } };
    },
    launch: () => undefined,
  });
  const spec = specification(directory.path);
  const { signal } = new AbortController();
  await expect(openEndpoint(directory.path, spec, signal)).rejects.toThrow("outcome unknown");
  await retireEndpoint(directory.path, spec, signal);
  await retireEndpoint(directory.path, spec, signal);
  await expect(openEndpoint(directory.path, spec, signal)).rejects.toThrow("already released");
});

interface Work {
  state: string;
  attempt: number;
  isArchived: boolean;
  isRetired: boolean;
  shouldDrop?: boolean;
  shouldExpire?: boolean;
  retireAfterMs?: number;
}

function taskResult(work: Work, seat: string, id: string, episode: string): JsonObject {
  const task = {
    id,
    seat,
    seatId: episode,
    attempt: work.attempt,
    state: work.state,
    goal: "worker",
    criteria: "application",
    dependsOn: [],
    createdAt: 1,
    updatedAt: 1,
    workingMs: 0,
    blockedMs: 0,
    corrections: 0,
  };
  return { ok: true, result: { task } };
}

function assigned(root: string, spec: Spec, work: Work): Disposable {
  const seat = spec.key.slice(0, SEAT_LENGTH);
  const id = `work-${spec.key}`;
  const episode = "seat_1";
  const launch = {
    launchKey: spec.key,
    session: "run:worker",
    declaration: "worker",
    scoped: true,
    seat,
    episode,
    cwd: root,
    directory: root,
    assignment: { id, attempt: 1 },
  };
  const result = (): JsonObject => taskResult(work, seat, id, episode);
  let retiredAt = 0;
  return standIn(root, Object.values(MANAGED_CAPABILITY), {
    inspect: () => {
      let status = "exited";
      if (retiredAt > 0 && work.retireAfterMs !== undefined) {
        status = "retiring";
        if (Date.now() - retiredAt >= work.retireAfterMs) {
          status = "settled";
        }
      }
      return { ok: true, result: { ...launch, status } };
    },
    // Fleet uses action instead of the managed op discriminator.
    undefined: ({ action, id: key, attempt }: JsonObject) => {
      if (action === "show" && key === id && attempt === 1) {
        return result();
      }
    },
    cancel: () => {
      if (work.state !== "working") {
        return { ok: false, error: "BACKEND_DENIED", reason: "task is already closed" };
      }
      work.state = "cancelled";
      if (work.shouldExpire === true) {
        setSystemTime(new Date(Date.now() + LIMIT_MS));
      }
      return result();
    },
    archive: () => {
      work.isArchived = true;
      if (work.shouldDrop === true) {
        work.shouldDrop = false;
        return;
      }
      return result();
    },
    retire: () => {
      work.isRetired = true;
      retiredAt = Date.now();
      let status = "settled";
      if (work.retireAfterMs !== undefined) {
        status = "retiring";
      }
      return { ok: true, result: { ...launch, status } };
    },
  });
}

for (const state of ["failed", "verified", "reported", "cancelled"]) {
  test(`cleanup preserves ${state} work across a lost archive reply`, async () => {
    using directory = replayDirectory();
    const spec = specification(directory.path);
    const work = { state, attempt: 1, isArchived: false, isRetired: false, shouldDrop: true };
    using _daemon = assigned(directory.path, spec, work);
    const { signal } = new AbortController();
    await expect(retireEndpoint(directory.path, spec, signal)).rejects.toThrow("outcome unknown");
    expect(work.isArchived).toBe(true);
    expect(work.isRetired).toBe(false);
    await retireEndpoint(directory.path, spec, signal);
    expect(work.isRetired).toBe(true);
    expect(work.state).toBe(state);
  });
}

test("cleanup never closes a different Fleet attempt", async () => {
  using directory = replayDirectory();
  const spec = specification(directory.path);
  const work = { state: "working", attempt: 2, isArchived: false, isRetired: false };
  using _daemon = assigned(directory.path, spec, work);
  const { signal } = new AbortController();
  await expect(retireEndpoint(directory.path, spec, signal)).rejects.toThrow("Missing endpoint assignment");
  expect(work.state).toBe("working");
  expect(work.isArchived).toBe(false);
  expect(work.isRetired).toBe(false);
});

test("expiry during cancellation leaves archive and retirement for recovery", async () => {
  using directory = replayDirectory();
  const spec = specification(directory.path);
  const work = { state: "working", attempt: 1, isArchived: false, isRetired: false, shouldExpire: true };
  using _daemon = assigned(directory.path, spec, work);
  const { signal } = new AbortController();
  try {
    await expect(retireEndpoint(directory.path, spec, signal)).rejects.toThrow("deadline elapsed");
    expect(work.state).toBe("cancelled");
    expect(work.isArchived).toBe(false);
    expect(work.isRetired).toBe(false);
  } finally {
    setSystemTime();
  }
  await retireEndpoint(directory.path, spec, signal);
  expect(work.isArchived).toBe(true);
  expect(work.isRetired).toBe(true);
});

const SHORT_BUDGET_MS = 100;
const STALLED_MS = 2000;

for (const stall of ["handshake", "release"]) {
  test(
    `cleanup stops waiting for a stalled ${stall} within its own budget`,
    async () => {
      using directory = replayDirectory();
      const spec = specification(directory.path);
      const endpoint = { ...spec.endpoint, cleanupMs: SHORT_BUDGET_MS };
      publish(`${directory.path}/host.token`, HOST_TOKEN);
      const hello = encodeFrame({
        ok: true,
        result: {
          authenticated: true,
          protocolVersion: 1,
          writeEnc: ["latin1", "base64"],
          capabilities: Object.values(MANAGED_CAPABILITY),
        },
      });
      if (!hello.ok) {
        throw new Error("Invalid handshake");
      }
      let greeted = false;
      const listener = Bun.listen({
        unix: `${directory.path}/seatd.sock`,
        socket: {
          data(socket: Bun.Socket): void {
            if (stall === "release" && !greeted) {
              greeted = true;
              socket.write(hello.value);
            }
          },
        },
      });
      try {
        const { signal } = new AbortController();
        await expect(retireEndpoint(directory.path, { ...spec, endpoint }, signal)).rejects.toThrow();
      } finally {
        listener.stop(true);
      }
    },
    STALLED_MS,
  );
}

test(
  "cancelling an opening endpoint stops waiting even if the daemon never finishes its handshake",
  async () => {
    using directory = replayDirectory();
    const spec = specification(directory.path);
    publish(`${directory.path}/host.token`, HOST_TOKEN);
    const stop = new AbortController();
    const listener = Bun.listen<undefined>({
      unix: `${directory.path}/seatd.sock`,
      socket: {
        data(): void {
          stop.abort(new Error("Withdrawn during admission"));
        },
      },
    });
    try {
      await expect(openEndpoint(directory.path, spec, stop.signal)).rejects.toThrow(
        "Withdrawn during admission",
      );
    } finally {
      listener.stop(true);
    }
  },
  STALLED_MS,
);

const ASYNC_SETTLE_DELAY_MS = 180;
const ASYNC_CLEANUP_BUDGET_MS = 1500;
const MAX_OBSERVED_RETIRE_MS = 800;

test(
  "cleanup observes inventory-only launch settlement promptly without directory writes",
  async () => {
    using directory = replayDirectory();
    const spec = specification(directory.path);
    const work = {
      state: "verified",
      attempt: 1,
      isArchived: false,
      isRetired: false,
      retireAfterMs: ASYNC_SETTLE_DELAY_MS,
    };
    using _daemon = assigned(directory.path, spec, work);
    const { signal } = new AbortController();
    const startedAt = Date.now();
    await retireEndpoint(
      directory.path,
      { ...spec, endpoint: { ...spec.endpoint, cleanupMs: ASYNC_CLEANUP_BUDGET_MS } },
      signal,
    );
    expect(work.isRetired).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(MAX_OBSERVED_RETIRE_MS);
  },
  LIMIT_MS,
);
