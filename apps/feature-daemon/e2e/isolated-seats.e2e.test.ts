import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { realPathOf } from "#adapters/host-files/_real-path.ts";
import { EXIT_FAILED, LONG_TEST_TIMEOUT_MS, seatdAt } from "./_cli.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { cleaned, cli, dispose, fixture, resource } from "./_isolation.ts";
import { waitUntil } from "./_real-holder.ts";

setDefaultTimeout(LONG_TEST_TIMEOUT_MS);
const HOST_ENV = /(?:SSH_|AWS_|SEATD_|TORAD_|DBUS_|OPENSHELL_|XDG_RUNTIME_DIR)/u;
const PRIVATE_METADATA = /control\.ts|policy\.yaml|--gateway|token/u;
const seat = "temporary";
const launch: readonly string[] = [
  "isolate",
  "launch",
  seat,
  "--mode",
  "ephemeral",
  "--remain-on-exit",
  "--env",
  "COLOR=green",
  "--",
];
const guest = ["guest-only", "-n", "x y", "雪", "'\n;$HOME"];
const sandbox: readonly string[] = [
  "isolate",
  "launch",
  seat,
  "--mode",
  "openshell",
  "--profile",
  "locked",
  "--remain-on-exit",
  "--",
  ...guest,
];

test("real PTYs have distinct empty workspaces, a clean environment and generation-scoped cleanup", async () => {
  const daemon = await fixture();
  try {
    const inspect = `env > "$1"; touch sentinel; read -r line; printf "%s" "$line" >> "$1"; exit 23`;
    const log = `${daemon.place.dir}/result`;
    const result = await cli(daemon, [...launch, "/bin/sh", "-c", inspect, "test", log]);
    const row = await resource(daemon, seat);
    const path = `${realPathOf(daemon.place.root)}/isolated/ephemeral/${row.resourceId}`;
    expect(result).toContain(row.resourceId);
    expect(result).not.toContain("token");
    await waitUntil(() => Bun.file(`${path}/workspace/sentinel`).exists(), "owned file");
    const output = await Bun.file(log).text();
    expect(output).toContain("COLOR=green");
    expect(output).toContain(`HOME=${path}/home`);
    expect(output).toContain(`TMPDIR=${path}/tmp`);
    expect(output).not.toMatch(HOST_ENV);
    await cli(daemon, [
      "isolate",
      "launch",
      "second",
      "--mode",
      "ephemeral",
      "--",
      "/bin/sh",
      "-c",
      "test ! -e sentinel && read -r x",
    ]);
    const other = await resource(daemon, "second");
    expect(other.resourceId).not.toBe(row.resourceId);
    expect(await cli(daemon, ["list"])).toContain(row.resourceId);
    expect(await cli(daemon, ["status", seat])).toContain(row.resourceId);
    expect(await cli(daemon, ["seatInfo", seat])).toContain(row.resourceId);
    expect(
      (
        await seatdAt(daemon.place.root, ["respawn"], {
          stdin: JSON.stringify({ seat, argv: ["true"] }),
        })
      ).exitCode,
    ).toBe(EXIT_FAILED);
    await cli(daemon, ["rename", seat, "moved"]);
    expect((await resource(daemon, "moved")).currentSeat).toBe("moved");
    unwrap(await daemon.host.write({ seat: "moved", bytes: "hello\r" }));
    await cleaned(daemon, seat, "reclaimed");
    expect(await Bun.file(`${path}/workspace/sentinel`).exists()).toBe(false);
    expect(await Bun.file(log).text()).toContain("hello");
    expect((await resource(daemon, "second")).cleanupStatus).toBe("active");
    await cli(daemon, [...launch, "/bin/cat"]);
    expect((await resource(daemon, seat)).resourceId).not.toBe(row.resourceId);
    await cli(daemon, ["isolate", "reconcile", "--resource", row.resourceId]);
    expect((await resource(daemon, seat)).cleanupStatus).toBe("active");
  } finally {
    await dispose(daemon);
  }
});

test("OpenShell runs only supervised create, answers with guest metadata and verifies deletion", async () => {
  const daemon = await fixture();
  try {
    const result = await cli(daemon, sandbox);
    const { dir } = daemon.place;
    await waitUntil(
      async () => (await resource(daemon, seat)).hasConfirmedProviderReadiness,
      "accepted guest",
    );
    const { resourceId } = await resource(daemon, seat);
    const name = `seatd-${resourceId.slice("res_".length)}`;
    const base = ["--gateway", "test", "--workspace", "private", "sandbox"];
    expect(await Bun.file(`${dir}/create.json`).json()).toEqual([
      ...base,
      "create",
      "--name",
      name,
      "--from",
      "example/image:fixed",
      "--policy",
      `${dir}/policy.yaml`,
      "--no-auto-providers",
      "--restart-policy",
      "never",
      "--no-create-retry",
      "--tty",
      "--timeout",
      "15",
      "--label",
      `seatd.resource-id=${resourceId}`,
      "--label",
      "seatd.managed-by=seatd",
      "--",
      ...guest,
    ]);
    const metadata = await cli(daemon, ["seatInfo", seat]);
    expect(metadata).toContain(JSON.stringify(guest));
    expect(metadata + result).not.toMatch(PRIVATE_METADATA);
    unwrap(await daemon.host.write({ seat, bytes: "answer\r" }));
    await cleaned(daemon, seat, "reclaimed");
    expect(await Bun.file(`${dir}/deleted`).json()).toEqual([...base, "delete", name]);
    expect(await cli(daemon, ["seatInfo", seat])).toContain('"exitCode":23');
  } finally {
    await dispose(daemon);
  }
});

for (const mode of ["unauthorized", "http", "offline", "degraded", "denied", "lint", "collision"]) {
  test(`preflight refuses ${mode} without create or cleanup`, async () => {
    const daemon = await fixture();
    try {
      const { dir, root } = daemon.place;
      await Bun.write(`${dir}/mode`, mode);
      expect((await seatdAt(root, sandbox)).exitCode).toBe(EXIT_FAILED);
      expect((await resource(daemon, seat)).cleanupStatus).toBe("failed");
      await cli(daemon, ["isolate", "reconcile"]);
      expect((await resource(daemon, seat)).cleanupStatus).toBe("failed");
      expect(await Bun.file(`${dir}/create.json`).exists()).toBe(false);
      expect(await Bun.file(`${dir}/deleted`).exists()).toBe(false);
    } finally {
      await dispose(daemon);
    }
  });
}
for (const mode of [
  "foreign",
  "changed",
  "wrongWorkspace",
  "unknown",
  "pending",
  "error",
  "failedDelete",
  "remains",
  "lost",
]) {
  test(`unverified teardown quarantines ${mode}`, async () => {
    const daemon = await fixture();
    try {
      const { dir } = daemon.place;
      await cli(daemon, sandbox);
      await waitUntil(async () => (await resource(daemon, seat)).hasConfirmedProviderReadiness, "ready");
      await Bun.write(`${dir}/mode`, mode);
      expect((await resource(daemon, seat)).hasConfirmedProviderReadiness).toBe(
        ["failedDelete", "remains", "lost"].includes(mode),
      );
      unwrap(await daemon.host.write({ seat, bytes: "done\r" }));
      await cleaned(daemon, seat, "quarantined");
      expect(await Bun.file(`${dir}/deleted`).exists()).toBe(["remains", "lost"].includes(mode));
      await Bun.write(`${dir}/mode`, "normal");
      await cli(daemon, ["isolate", "reconcile"]);
      await cleaned(daemon, seat, "reclaimed");
    } finally {
      await dispose(daemon);
    }
  });
}
test("malformed JSON diagnostics do not establish provider absence", async () => {
  const daemon = await fixture();
  try {
    const { dir, root } = daemon.place;
    await Bun.write(`${dir}/mode`, "malformed");
    expect((await seatdAt(root, sandbox)).exitCode).toBe(EXIT_FAILED);
    expect((await resource(daemon, seat)).reason).toBe("absence_unconfirmed");
    expect(await Bun.file(`${dir}/create.json`).exists()).toBe(false);
  } finally {
    await dispose(daemon);
  }
});
const TEARDOWN_SECONDS = 2;
for (const [mode, status] of [
  ["deleting", "reclaimed"],
  ["stalled", "quarantined"],
] as const) {
  test(`pending deletion: ${mode} is polled to authenticated absence or timeout`, async () => {
    const daemon = await fixture(TEARDOWN_SECONDS);
    try {
      const { dir } = daemon.place;
      await cli(daemon, sandbox);
      await waitUntil(async () => (await resource(daemon, seat)).hasConfirmedProviderReadiness, "ready");
      await Bun.write(`${dir}/mode`, mode);
      unwrap(await daemon.host.write({ seat, bytes: "done\r" }));
      await cleaned(daemon, seat, status);
      expect(await Bun.file(`${dir}/polled`).exists()).toBe(true);
      expect(await Bun.file(`${dir}/object.json`).exists()).toBe(mode === "stalled");
    } finally {
      await dispose(daemon);
    }
  });
}
test("reconcile confirms deletion between lookups without a second delete", async () => {
  const daemon = await fixture();
  try {
    const { dir } = daemon.place;
    await cli(daemon, sandbox);
    await waitUntil(async () => (await resource(daemon, seat)).hasConfirmedProviderReadiness, "ready");
    await Bun.write(`${dir}/mode`, "pending");
    unwrap(await daemon.host.write({ seat, bytes: "done\r" }));
    await cleaned(daemon, seat, "quarantined");

    await Bun.write(`${dir}/deleted`, "already requested");
    await Bun.write(`${dir}/mode`, "deleting");
    await cli(daemon, ["isolate", "reconcile"]);
    expect((await resource(daemon, seat)).cleanupStatus).toBe("reclaimed");
    expect(await Bun.file(`${dir}/deleted`).text()).toBe("already requested");
    expect(await Bun.file(`${dir}/object.json`).exists()).toBe(false);
  } finally {
    await dispose(daemon);
  }
});

test("a late provider deletion cannot reach a replacement with the same name", async () => {
  const daemon = await fixture();
  const { dir, root } = daemon.place;
  try {
    await cli(daemon, sandbox);
    await waitUntil(async () => (await resource(daemon, seat)).hasConfirmedProviderReadiness, "ready");
    const original = await resource(daemon, seat);
    await Bun.write(`${dir}/mode`, "pauseDelete");
    unwrap(await daemon.host.write({ seat, bytes: "done\r" }));
    await waitUntil(() => Bun.file(`${dir}/deleted`).exists(), "delete requested");
    await cli(daemon, [...launch, "/bin/sh", "-c", "touch marker && read -r line"]);
    const replacement = await resource(daemon, seat);
    expect(replacement.resourceId).not.toBe(original.resourceId);
    const marker = Bun.file(`${root}/isolated/ephemeral/${replacement.resourceId}/workspace/marker`);
    await waitUntil(() => marker.exists(), "replacement workspace");
    await Bun.write(`${dir}/release`, "1");
    const query = ["isolate", "status", "--resource", original.resourceId];
    await waitUntil(async () => (await cli(daemon, query)).includes('"reclaimed"'), "original retired");
    expect((await resource(daemon, seat)).cleanupStatus).toBe("active");
    expect(await marker.exists()).toBe(true);
  } finally {
    await Bun.write(`${dir}/release`, "1");
    await dispose(daemon);
  }
});

test("stop aborts pending preflight before any provider object can be launched", async () => {
  const daemon = await fixture();
  try {
    const { dir, root } = daemon.place;
    await Bun.write(`${dir}/mode`, "slow");
    const pending = seatdAt(root, sandbox);
    try {
      await waitUntil(() => Bun.file(`${dir}/waiting`).exists(), "blocked preflight");
      expect(refusalOf(await daemon.host.recover()).error).toBe("BACKEND_DENIED");
      const declaration = { seat, provider: "/bin/cat", workDir: daemon.place.home };
      expect(refusalOf(await daemon.host.declare(declaration)).error).toBe("BACKEND_DENIED");
    } finally {
      await Promise.all([cli(daemon, ["stop", seat]), pending]);
    }
    expect((await pending).exitCode).toBe(EXIT_FAILED);
    expect(await Bun.file(`${dir}/create.json`).exists()).toBe(false);
  } finally {
    await dispose(daemon);
  }
});
