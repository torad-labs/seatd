import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { VERB_TABLE } from "@seatd/protocol/verbs";
import { createCleanups } from "./_cleanups.ts";
import { EXIT_BAD_INVOCATION, EXIT_FAILED, LONG_TEST_TIMEOUT_MS, seatdAt } from "./_cli.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { cleaned, cli, dispose, fixture, resource } from "./_isolation.ts";
import { waitUntil } from "./_real-holder.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
setDefaultTimeout(LONG_TEST_TIMEOUT_MS);

test("actual seat, attach and configured role principals cannot even parse isolation requests", async () => {
  const daemon = await cleanups.startDaemon({ roles: ["operator"] });
  const started = unwrap(await daemon.host.spawn({ seat: "shell", provider: "/bin/bash" }));
  const clients = await Promise.all([
    daemon.connect(started.token),
    daemon.connect(unwrap(await daemon.host.mintAttachToken("shell")).token),
    daemon.connect(await daemon.root.readRoleToken("operator")),
  ]);
  try {
    const verbs = ["spawnIsolated", "isolationStatus", "isolationReconcile"] as const;
    await Promise.all(
      clients.map(async (client) => {
        for (const verb of verbs) {
          const refusal = refusalOf(
            await client.call(verb, { args: { unexpected: true }, read: VERB_TABLE[verb].readResult }),
          );
          expect(refusal.error).toBe("PRINCIPAL_DENIED");
        }
      }),
    );
  } finally {
    for (const client of clients) {
      client.close();
    }
  }
});
test("CLI refuses non-host credentials and remote selection before connection", async () => {
  const root = "/tmp/seatd-missing-isolation-fixture";
  const args = ["isolate", "status"];
  const refusals = await Promise.all(
    ["SEATD_SEAT_TOKEN", "TORAD_ATTACH_TOKEN", "SEATD_ROLE_TOKEN"].map((key) =>
      seatdAt(root, args, { env: [[key, "test"]] }),
    ),
  );
  for (const reply of refusals) {
    expect(reply.exitCode).toBe(EXIT_FAILED);
    expect(reply.stderr).toContain("local host");
  }
  expect((await seatdAt(root, ["--remote", "invalid.example", ...args])).exitCode).toBe(EXIT_BAD_INVOCATION);
});
test("natural exit releases a disposable name for declarations and daemon-wide recovery", async () => {
  const daemon = await fixture();
  try {
    const { host } = daemon;
    const seat = "demo";
    const declaration = { provider: "/bin/cat", workDir: daemon.place.home };
    unwrap(await host.declare({ ...declaration, seat: "unrelated" }));
    await cli(daemon, ["isolate", "launch", seat, "--mode", "ephemeral", "--", "/bin/true"]);
    await cleaned(daemon, seat, "reclaimed");
    const original = await resource(daemon, seat);
    expect(unwrap(await host.list()).seats).toEqual([]);
    expect(refusalOf(await host.stop(seat)).error).toBe("UNKNOWN_SEAT");
    expect(unwrap(await host.recover()).recovered).toMatchObject([{ seat: "unrelated" }]);
    unwrap(await host.declare({ ...declaration, seat }));
    unwrap(await host.start({ seat }));
    expect(unwrap(await host.alive(seat)).isAlive).toBe(true);
    expect(await resource(daemon, seat)).toEqual(original);
  } finally {
    await dispose(daemon);
  }
});

test("a retained isolated exit refuses declaration, recovery and native respawn until stopped", async () => {
  const daemon = await fixture();
  try {
    const { host } = daemon;
    const seat = "kept";
    const declaration = { seat, provider: "/bin/cat", workDir: daemon.place.home };
    const launch = ["isolate", "launch", seat, "--mode", "ephemeral", "--remain-on-exit", "--", "/bin/true"];
    await cli(daemon, launch);
    await cleaned(daemon, seat, "reclaimed");
    expect(refusalOf(await host.recover()).error).toBe("BACKEND_DENIED");
    expect(refusalOf(await host.declare(declaration)).error).toBe("BACKEND_DENIED");
    const respawn = await host.call("respawn", {
      args: { seat, argv: ["/bin/cat"] },
      read: VERB_TABLE.respawn.readResult,
    });
    expect(refusalOf(respawn).error).toBe("BACKEND_DENIED");
    expect(unwrap(await host.stop(seat)).isKilled).toBe(true);
    unwrap(await host.declare(declaration));
    expect(unwrap(await host.recover()).recovered).toMatchObject([{ seat }]);
  } finally {
    await dispose(daemon);
  }
});

test("a refused isolated collision leaves no ledger row and cannot intercept a native stop", async () => {
  const daemon = await fixture();
  try {
    const { host } = daemon;
    const seat = "alpha";
    const incumbent = unwrap(await host.spawn({ seat, provider: "/bin/cat", workDir: daemon.place.home }));
    const launch = {
      args: { seat, mode: "ephemeral", argv: ["/bin/true"], detached: true },
      read: VERB_TABLE.spawnIsolated.readResult,
    };
    const query = { args: { seat }, read: VERB_TABLE.isolationStatus.readResult };
    expect(refusalOf(await host.call("spawnIsolated", launch)).error).toBe("SPAWN_FAILED");
    expect(unwrap(await host.call("isolationStatus", query)).resources).toEqual([]);
    expect(unwrap(await host.list()).seats).toMatchObject([{ seat, pid: incumbent.pid }]);
    const [rejected, stopped] = await Promise.all([host.call("spawnIsolated", launch), host.stop(seat)]);
    expect(refusalOf(rejected).error).toBe("SPAWN_FAILED");
    expect(unwrap(stopped).isKilled).toBe(true);
    await waitUntil(async () => !unwrap(await host.alive(seat)).isAlive, "native incumbent gone");
    expect(unwrap(await host.call("isolationStatus", query)).resources).toEqual([]);
  } finally {
    await dispose(daemon);
  }
});

test("declarations and isolated seats exclude one another with no native relaunch", async () => {
  const daemon = await fixture();
  try {
    const { root } = daemon.place;
    const launch = ["isolate", "launch", "solo", "--mode", "ephemeral", "--", "/bin/cat"];
    const declare = ["declare", "solo", "--provider", "/bin/cat"];
    await cli(daemon, declare);
    expect((await seatdAt(root, launch)).exitCode).toBe(EXIT_FAILED);
    const query = { args: { seat: "solo" }, read: VERB_TABLE.isolationStatus.readResult };
    expect(unwrap(await daemon.host.call("isolationStatus", query)).resources).toEqual([]);
    await cli(daemon, ["undeclare", "solo"]);
    await cli(daemon, launch);
    const before = await resource(daemon, "solo");
    const refusals = await Promise.all(
      [declare, ["start", "solo"], ["restart", "solo"], ["resume", "solo"], ["recover"]].map((args) =>
        seatdAt(root, args),
      ),
    );
    for (const reply of refusals) {
      expect(reply.exitCode).toBe(EXIT_FAILED);
    }
    expect(await resource(daemon, "solo")).toEqual(before);
  } finally {
    await dispose(daemon);
  }
});
