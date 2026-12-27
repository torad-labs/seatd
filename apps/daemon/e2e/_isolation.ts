import { expect } from "@seatd/host/_seated-tests";
import type { IsolationStatus } from "@seatd/protocol/isolation.types";
import { ISOLATION_STATUS } from "@seatd/protocol/verb-spawn-isolated";
import { seatdAt } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "./_plain-daemon.ts";
import { waitUntil } from "./_real-holder.ts";

const policy = `version: 1
landlock:
  compatibility: hard_requirement
filesystem_policy:
  include_workdir: false
  read_write: [/tmp]
network_policies: {}
`;
const limits = { provisionTimeoutSeconds: 15, teardownTimeoutSeconds: 10 };
function settings(): Record<string, string> {
  const env = new Map([
    ["SEATD_ALLOW_UNCAPPED", "1"],
    ["SSH_AUTH_SOCK", "test-only-agent"],
    ["AWS_ACCESS_KEY_ID", "test-only-key"],
  ]);

  return Object.fromEntries(env);
}
async function configure(
  place: PlainPlace,
  teardownTimeoutSeconds = limits.teardownTimeoutSeconds,
): Promise<void> {
  const { dir, root } = place;
  const executable = `${dir}/control.ts`;
  const source = await Bun.file(`${import.meta.dir}/_fake-openshell-cli.ts`).text();
  await Bun.write(executable, `#!${process.execPath}\n${source}`);
  expect(await Bun.spawn(["chmod", "700", executable]).exited).toBe(0);
  await Bun.write(`${dir}/mode`, "normal");
  await Bun.write(`${dir}/policy.yaml`, policy);
  const profiles = {
    locked: {
      gateway: "test",
      workspace: "private",
      image: "example/image:fixed",
      policy: `${dir}/policy.yaml`,
      ...limits,
      teardownTimeoutSeconds,
    },
  };
  const openshell = {
    isEnabled: true,
    executable,
    configDir: dir,
    supportedPlatforms: ["linux-x64", "linux-arm64", "darwin-arm64"],
    profiles,
  };
  await Bun.write(`${root}/isolation.json`, JSON.stringify({ version: 1, openshell }));
  expect(await Bun.spawn(["chmod", "600", `${root}/isolation.json`, `${dir}/policy.yaml`]).exited).toBe(0);
}

async function fixture(teardownTimeoutSeconds?: number): Promise<PlainDaemon> {
  const place = await plainPlace("private");
  try {
    await configure(place, teardownTimeoutSeconds);
    return await bootPlainDaemon(place, settings());
  } catch (error) {
    await removePlace(place);
    throw error;
  }
}
async function dispose(daemon: PlainDaemon): Promise<void> {
  await daemon.close();
  await removePlace(daemon.place);
}
async function resource(daemon: Pick<PlainDaemon, "host">, seat: string): Promise<IsolationStatus> {
  const reply = unwrap(
    await daemon.host.call("isolationStatus", { args: { seat }, read: ISOLATION_STATUS.readResult }),
  );
  const rows: IsolationStatus[] = JSON.parse(JSON.stringify(reply.resources));
  const [row] = rows;
  if (row === undefined) {
    throw new Error("missing resource");
  }
  return row;
}
async function acceptedGuest(daemon: PlainDaemon, seat: string, what = "ready"): Promise<void> {
  await waitUntil(async () => (await resource(daemon, seat)).hasConfirmedProviderReadiness, what);
}

async function cleaned(daemon: PlainDaemon, seat: string, status: string): Promise<void> {
  await waitUntil(async () => (await resource(daemon, seat)).cleanupStatus === status, `${seat} ${status}`);
}
async function cli(daemon: PlainDaemon, args: readonly string[]): Promise<string> {
  const run = await seatdAt(daemon.place.root, ["--json", ...args]);
  if (run.exitCode !== 0) {
    throw new Error(`CLI failed: ${run.stdout} ${run.stderr}`);
  }
  return run.stdout;
}

export { acceptedGuest, cleaned, cli, configure, dispose, fixture, resource, settings };
