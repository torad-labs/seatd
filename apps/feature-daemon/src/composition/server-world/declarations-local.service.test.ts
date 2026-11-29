import { describe, expect, test } from "bun:test";
import {
  answeredAtOnce,
  CLAUDE,
  LOOPBACK_ENDPOINT,
  launchedAs,
  newestOf,
  reasonOf,
  seatNamed,
  storedBy,
} from "./_declarations-world.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

const LOCAL_HARNESS = "/usr/bin/openclaw";
const REMOTE_ENDPOINT = ["http://127.0.0.1:8080", "evil.example/v1"].join("@");

/** A local row as only a hand edit of the store could leave it, which declare would refuse. */
function storedLocal(world: MemoryFeatures, seatRaw: string, endpoint: string | undefined): void {
  world.declarationRows.put({
    seat: seatNamed(seatRaw),
    provider: "local",
    workDir: "/x",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: undefined,
    endpoint,
    declaredAt: 0,
    updatedAt: 0,
  });
}

describe("start of a local seat", () => {
  test("a configured local alias starts without a declared endpoint", async () => {
    const world = createMemoryFeatures({ hasLocalHarness: true });
    const result = await world.drive(
      world.declarations.start({ seat: "builder-a", provider: "local", workDir: "/x" }),
    );
    expect(result.ok).toBe(true);
    const spec = launchedAs(newestOf(world, "builder-a"));
    expect(spec.executable).toBe(LOCAL_HARNESS);
    expect(spec.env.OPENAI_BASE_URL).toBeUndefined();
  });

  test("a local seat starts from its declaration, with the declared endpoint and no session pin", async () => {
    const world = createMemoryFeatures({ hasLocalHarness: true });
    world.declarations.declare({
      seat: "builder-a",
      provider: "local",
      workDir: "/x",
      endpoint: LOOPBACK_ENDPOINT,
    });
    const result = await world.drive(world.declarations.start({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    const spec = launchedAs(newestOf(world, "builder-a"));
    expect(spec.executable).toBe(LOCAL_HARNESS);
    expect(spec.env.OPENAI_BASE_URL).toBe(LOOPBACK_ENDPOINT);
    expect(spec.args).toEqual([]);
  });
});

describe("declare accepts an absent endpoint and refuses a supplied endpoint that leaves this machine", () => {
  test("endpoint support never requires an endpoint, while a supplied remote endpoint is refused", () => {
    const world = createMemoryFeatures({ hasLocalHarness: true });

    const bare = world.declarations.declare({ seat: "a", provider: "local", workDir: "/x" });
    const remote = world.declarations.declare({
      seat: "a",
      provider: "local",
      workDir: "/x",
      endpoint: REMOTE_ENDPOINT,
    });

    expect(bare.ok).toBe(true);
    expect(reasonOf(remote)).toBe(
      "malformed: endpoint must be loopback http(s)://<host>:<port> or unix:<absolute path>",
    );
    expect(storedBy(world, "a")?.endpoint).toBeUndefined();
  });

  test("declare refuses an endpoint for any other provider", () => {
    const world = createMemoryFeatures();
    const result = world.declarations.declare({
      seat: "a",
      provider: "claude",
      workDir: "/x",
      endpoint: LOOPBACK_ENDPOINT,
    });
    expect(reasonOf(result)).toBe("malformed: an endpoint is declared only for provider local, not claude");
  });
});

describe("a local seat's endpoint is kept by a re-declare and dropped by a change of provider", () => {
  test("a re-declare keeps a local seat's endpoint, and declaring another provider drops it", () => {
    const world = createMemoryFeatures({ hasLocalHarness: true });
    world.declarations.declare({
      seat: "a",
      provider: "local",
      workDir: "/x",
      endpoint: "unix:/run/model.sock",
    });

    world.declarations.declare({ seat: "a", provider: "local", workDir: "/y" });
    const kept = storedBy(world, "a")?.endpoint;
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/y" });

    expect(kept).toBe("unix:/run/model.sock");
    expect(storedBy(world, "a")?.endpoint).toBeUndefined();
  });

  test("a start that switches a local seat to another provider drops its endpoint", async () => {
    const world = createMemoryFeatures({ hasLocalHarness: true });
    world.declarations.declare({ seat: "a", provider: "local", workDir: "/x", endpoint: LOOPBACK_ENDPOINT });

    const started = await world.drive(world.declarations.start({ seat: "a", provider: "claude" }));

    expect(started.ok).toBe(true);
    const spec = launchedAs(newestOf(world, "a"));
    expect(spec.executable).toBe(CLAUDE);
    expect(spec.env.OPENAI_BASE_URL).toBeUndefined();
    expect(storedBy(world, "a")?.endpoint).toBeUndefined();
  });

  test("switching between two endpoint-capable profiles also drops the old endpoint", async () => {
    const world = createMemoryFeatures({
      hasLocalHarness: true,
      harnessProfiles: JSON.stringify([
        { provider: "quill", executable: "quill", endpointEnv: "QUILL_BASE_URL" },
      ]),
    });
    world.declarations.declare({ seat: "a", provider: "local", workDir: "/x", endpoint: LOOPBACK_ENDPOINT });
    const started = await world.drive(world.declarations.start({ seat: "a", provider: "quill" }));
    expect(started.ok).toBe(true);
    const spec = launchedAs(newestOf(world, "a"));
    expect(spec.executable).toBe("/usr/bin/quill");
    expect(spec.env.QUILL_BASE_URL).toBeUndefined();
    expect(storedBy(world, "a")?.endpoint).toBeUndefined();
  });
});

describe("optional endpoint support at start and recovery", () => {
  test("a stored row without an endpoint starts; a supplied remote endpoint is refused", async () => {
    const world = createMemoryFeatures({ hasLocalHarness: true });
    storedLocal(world, "bare", undefined);
    storedLocal(world, "remote", "http://10.0.0.5:8080");

    const bare = await world.drive(world.declarations.start({ seat: "bare" }));
    const remote = await answeredAtOnce(world.declarations.start({ seat: "remote" }));

    expect(bare.ok).toBe(true);
    expect(reasonOf(remote)).toBe(
      "providerUntrusted: declared endpoint must be loopback http(s)://<host>:<port> or unix:<absolute path>",
    );
    expect(world.launcher.processes).toHaveLength(1);
    expect(launchedAs(newestOf(world, "bare")).env.OPENAI_BASE_URL).toBeUndefined();
  });

  test("recover starts declarations with and without optional endpoints", async () => {
    const world = createMemoryFeatures({ hasLocalHarness: true });
    world.declarations.declare({
      seat: "healthy",
      provider: "local",
      workDir: "/x",
      endpoint: LOOPBACK_ENDPOINT,
    });
    storedLocal(world, "bare", undefined);

    const result = await world.drive(world.declarations.recover());

    expect(result.recovered.map((row) => row.seat)).toEqual([seatNamed("healthy"), seatNamed("bare")]);
    expect(result.failed).toEqual([]);
    expect(world.launcher.processes.map(({ spec }) => spec.env.OPENAI_BASE_URL)).toEqual([
      LOOPBACK_ENDPOINT,
      undefined,
    ]);
  });
});
