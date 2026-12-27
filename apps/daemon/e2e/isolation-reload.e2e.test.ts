import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { EXIT_FAILED, LONG_TEST_TIMEOUT_MS, seatdAt } from "./_cli.ts";
import { cleaned, cli, dispose, fixture, resource } from "./_isolation.ts";
import type { PlainDaemon } from "./_plain-daemon.ts";
import { waitUntil } from "./_real-holder.ts";

setDefaultTimeout(LONG_TEST_TIMEOUT_MS);
const seat = "trial";
const launch: readonly string[] = [
  "isolate",
  "launch",
  seat,
  "--mode",
  "openshell",
  "--profile",
  "locked",
  "--",
  "guest",
];

async function reload(daemon: PlainDaemon, json: string): Promise<void> {
  await Bun.write(`${daemon.place.root}/isolation.json`, json);
  const count = async (): Promise<number> =>
    (await daemon.logLines()).filter((line) => line.message === "reloaded the harness profiles file").length;
  const before = await count();
  process.kill(daemon.pid, "SIGHUP");
  await waitUntil(async () => (await count()) > before, "SIGHUP");
}

test("invalid reload retains the profile; disabling it does not strand a running generation", async () => {
  const daemon = await fixture();
  try {
    const { dir, root } = daemon.place;
    const original = await Bun.file(`${root}/isolation.json`).text();
    await reload(daemon, original.replace("linux-x64", "unsupported"));
    await Bun.write(`${dir}/mode`, "rejected");
    await cli(daemon, launch);
    await waitUntil(async () => (await resource(daemon, seat)).providerPhase === "Ready", "object");
    expect((await resource(daemon, seat)).hasConfirmedProviderReadiness).toBe(false);
    await reload(daemon, JSON.stringify({ version: 1, openshell: { isEnabled: false } }));
    await cli(daemon, ["stop", seat]);
    await cleaned(daemon, seat, "reclaimed");
    expect(await Bun.file(`${dir}/deleted`).exists()).toBe(true);
    expect((await seatdAt(root, launch)).exitCode).toBe(EXIT_FAILED);
  } finally {
    await dispose(daemon);
  }
});

test("a changed policy or missing binary fails closed without launching the guest on the host", async () => {
  const daemon = await fixture();
  try {
    const { dir, root } = daemon.place;
    const path = `${dir}/policy.yaml`;
    const original = await Bun.file(path).text();
    await Bun.write(path, "version: 1\n");
    expect((await seatdAt(root, launch)).exitCode).toBe(EXIT_FAILED);
    expect((await resource(daemon, seat)).reason).toBe("policy_changed");
    await Bun.write(path, original);
    await Bun.file(`${dir}/control.ts`).delete();
    expect((await seatdAt(root, launch)).exitCode).toBe(EXIT_FAILED);
    expect(await Bun.file(`${dir}/create.json`).exists()).toBe(false);
  } finally {
    await dispose(daemon);
  }
});
