import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { VERB_TABLE } from "@seatd/protocol/verbs";
import { createCleanups } from "./_cleanups.ts";
import { EXIT_BAD_INVOCATION, EXIT_FAILED, LONG_TEST_TIMEOUT_MS, seatdAt } from "./_cli.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { cli, dispose, fixture, resource } from "./_isolation.ts";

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
test("declarations and isolated seats exclude one another with no native relaunch", async () => {
  const daemon = await fixture();
  try {
    const { root } = daemon.place;
    const launch = ["isolate", "launch", "solo", "--mode", "ephemeral", "--", "/bin/cat"];
    const declare = ["declare", "solo", "--provider", "/bin/cat"];
    await cli(daemon, declare);
    expect((await seatdAt(root, launch)).exitCode).toBe(EXIT_FAILED);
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
