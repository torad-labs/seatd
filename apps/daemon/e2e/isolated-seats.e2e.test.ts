import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { realPathOf } from "#adapters/host-files/root-folder.adapter.ts";
import { EXIT_FAILED, LONG_TEST_TIMEOUT_MS, seatdAt } from "./_cli.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { acceptedGuest, cleaned, cli, dispose, fixture, resource } from "./_isolation.ts";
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
const lockedProfile: readonly string[] = [
  "--mode",
  "openshell",
  "--profile",
  "locked",
  "--remain-on-exit",
  "--",
  ...guest,
];
const sandbox: readonly string[] = ["isolate", "launch", seat, ...lockedProfile];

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
    await acceptedGuest(daemon, seat, "accepted guest");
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

test("failed preflight records each refusal without creating or deleting anything, even on reconciliation", async () => {
  const daemon = await fixture();
  try {
    const { dir, root } = daemon.place;
    for (const [mode, reason] of [
      ["unauthorized", "gateway_not_authenticated"],
      ["http", "gateway_not_authenticated"],
      ["offline", "gateway_not_authenticated"],
      ["degraded", "gateway_unhealthy"],
      ["lint", "policy_lint_failed"],
      ["collision", "name_collision"],
      ["denied", "absence_unconfirmed"],
      ["malformed", "absence_unconfirmed"],
    ] as const) {
      await Bun.write(`${dir}/mode`, mode);
      const args = ["isolate", "launch", mode, ...lockedProfile];
      expect((await seatdAt(root, args)).exitCode, mode).toBe(EXIT_FAILED);
      expect(await resource(daemon, mode), mode).toMatchObject({ cleanupStatus: "failed", reason });
      await cli(daemon, ["isolate", "reconcile"]);
      expect((await resource(daemon, mode)).cleanupStatus, mode).toBe("failed");
      expect(await Bun.file(`${dir}/create.json`).exists(), mode).toBe(false);
      expect(await Bun.file(`${dir}/deleted`).exists(), mode).toBe(false);
    }
  } finally {
    await dispose(daemon);
  }
});

async function quarantineEvidence(
  mode: string,
): Promise<{ isReady: boolean; reason: string | undefined; hasDeleteMarker: boolean }> {
  const daemon = await fixture();
  try {
    const { dir } = daemon.place;
    await cli(daemon, sandbox);
    await acceptedGuest(daemon, seat, `${mode}: ready`);
    await Bun.write(`${dir}/mode`, mode);
    const isReady = (await resource(daemon, seat)).hasConfirmedProviderReadiness;
    unwrap(await daemon.host.write({ seat, bytes: "done\r" }));
    await cleaned(daemon, seat, "quarantined");
    const { reason } = await resource(daemon, seat);
    const hasDeleteMarker = await Bun.file(`${dir}/deleted`).exists();
    await Bun.write(`${dir}/mode`, "normal");
    await cli(daemon, ["isolate", "reconcile"]);
    await cleaned(daemon, seat, "reclaimed");
    return { isReady, reason, hasDeleteMarker };
  } catch (cause) {
    throw new Error(`teardown: ${mode}`, { cause });
  } finally {
    await dispose(daemon);
  }
}

test("unsafe provider observations revoke readiness and quarantine without deletion until reconciliation", async () => {
  for (const [mode, reason] of [
    ["foreign", "ownership_mismatch"],
    ["changed", "ownership_mismatch"],
    ["wrongWorkspace", "ownership_mismatch"],
    ["unknown", "unknown_phase"],
    ["pending", "driver_operation_pending"],
    ["error", "cleanup_error"],
  ] as const) {
    expect(await quarantineEvidence(mode), mode).toEqual({ isReady: false, reason, hasDeleteMarker: false });
  }
});

test("a ready guest remains quarantined until deletion succeeds and authenticated absence is confirmed", async () => {
  for (const [mode, reason, hasDeleteMarker] of [
    ["failedDelete", "delete_failed", false],
    ["remains", "sandbox_remains", true],
    ["lost", "provider_unavailable", true],
  ] as const) {
    expect(await quarantineEvidence(mode), mode).toEqual({ isReady: true, reason, hasDeleteMarker });
  }
});

const TEARDOWN_SECONDS = 2;
test("pending deletion is polled until authenticated absence or timeout", async () => {
  for (const [mode, status] of [
    ["deleting", "reclaimed"],
    ["stalled", "quarantined"],
  ] as const) {
    const daemon = await fixture(TEARDOWN_SECONDS);
    try {
      const { dir } = daemon.place;
      await cli(daemon, sandbox);
      await acceptedGuest(daemon, seat, `${mode}: ready`);
      await Bun.write(`${dir}/mode`, mode);
      unwrap(await daemon.host.write({ seat, bytes: "done\r" }));
      await cleaned(daemon, seat, status);
      expect(await Bun.file(`${dir}/polled`).exists(), mode).toBe(true);
      expect(await Bun.file(`${dir}/object.json`).exists(), mode).toBe(mode === "stalled");
    } finally {
      await dispose(daemon);
    }
  }
});

test("reconcile confirms deletion between lookups without a second delete", async () => {
  const daemon = await fixture();
  try {
    const { dir } = daemon.place;
    await cli(daemon, sandbox);
    await acceptedGuest(daemon, seat);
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
    await acceptedGuest(daemon, seat);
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
