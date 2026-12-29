import type { ClientFailure } from "@seatd/client/client-failure";
import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import {
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
  MANAGED_UNKNOWN_LAUNCH,
  type ManagedLaunch,
} from "@seatd/protocol/managed-pipes";
import type { Result } from "@seatd/protocol/protocol-result";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { until } from "./_holder-activity-rig.ts";
import { DEADLINE, launchKey, managedFixture, peerSupport, request } from "./_managed-pipe.ts";
import type { PlainDaemon } from "./_plain-daemon.ts";

/* A managed session that cannot start is recorded as failed with the reason, and nothing else is started for it. */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const { home, boot } = managedFixture(cleanups);
/** Notes what it was asked, and offers what a `seatd-pipe` offered before managed sessions. */
const OLD_LAUNCHER = `#!/bin/sh
touch "$0.$1"
echo 'usage: seatd-pipe [--name NAME] COMMAND' >&2
`;

/** The launch once it has ended. */
async function ended(host: SeatdClient, key = launchKey): Promise<ManagedLaunch> {
  return await until(
    async () => {
      const seen = unwrap(await managed(host, { op: "inspect", launchKey: key }));
      if (seen.status === "failed" || seen.status === "exited") {
        return seen;
      }
    },
    "the launch to end",
    DEADLINE,
  );
}

test(
  "a missing launcher and then an obsolete install each fail with a stable reason without starting a session",
  async () => {
    const place = await home();
    const old = `${place.home}/seatd-pipe`;
    const daemon = await boot(place, { [SEATD_VARIABLE.managedLauncher.current]: old });
    const failure = unwrap(await managed(daemon.host, request(place)));
    expect(failure).toMatchObject({ status: "failed", reason: expect.stringContaining("no seatd-pipe at") });
    expect(unwrap(await managed(daemon.host, request(place)))).toEqual(failure);

    await Bun.write(old, OLD_LAUNCHER);
    expect(await Bun.spawn(["chmod", "700", old]).exited).toBe(0);
    const updated = unwrap(
      await managed(daemon.host, { ...request(place), launchKey: "installed", seat: "reader" }),
    );
    expect(updated).toMatchObject({ status: "failed", reason: expect.stringContaining("same release") });
    expect(await Bun.file(`${old}.--help`).exists()).toBe(true);
    expect(await Bun.file(`${old}.--managed-v2`).exists()).toBe(false);
    expect(unwrap(await managed(daemon.host, request(place)))).toEqual(failure);
  },
  DEADLINE,
);

const support = peerSupport();

async function probeLauncher(): Promise<{
  daemon: PlainDaemon;
  old: string;
  reply: Result<ManagedLaunch, ClientFailure>;
}> {
  const place = await home();
  const old = `${place.home}/seatd-pipe`;
  await Bun.write(old, OLD_LAUNCHER.replace("[--name NAME]", "[--managed-v2 DIR] [--record-program]"));
  expect(await Bun.spawn(["chmod", "700", old]).exited).toBe(0);
  const daemon = await boot(place, { [SEATD_VARIABLE.managedLauncher.current]: old });
  const asked = { ...request(place), scoped: true } as const;
  const reply = await managed(daemon.host, asked);
  expect(await Bun.file(`${old}.--managed-v2`).exists()).toBe(false);
  return { daemon, old, reply };
}

if (support === "live") {
  test(
    "a managed launcher without the admission gate is never invoked for scoped work",
    async () => {
      const { reply, old } = await probeLauncher();
      expect(unwrap(reply)).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("scoped launch"),
      });
      expect(await Bun.file(`${old}.--help`).exists()).toBe(true);
    },
    DEADLINE,
  );
} else {
  test(
    `${support} peers reject a scoped launch before probing the launcher or reserving the key`,
    async () => {
      const { daemon, reply, old } = await probeLauncher();
      expect(reply).toMatchObject({
        ok: false,
        error: { kind: "refused", reason: `daemon does not advertise ${MANAGED_LAUNCH_SCOPED_CAPABILITY}` },
      });
      expect(await Bun.file(`${old}.--help`).exists()).toBe(false);
      expect(await managed(daemon.host, { op: "inspect", launchKey })).toMatchObject({
        ok: false,
        error: { kind: "refused", reason: MANAGED_UNKNOWN_LAUNCH },
      });
    },
    DEADLINE,
  );
}

if (support === "live") {
  test(
    "even the first connection from a scoped program is refused with the real host credential",
    async () => {
      const place = await home();
      const daemon = await boot(place);
      const asked = request(place);
      const probe = Bun.fileURLToPath(new URL("./_scoped-launch-probe.ts", import.meta.url));
      const marker = `${place.home}/answer`;
      const argv = [process.execPath, probe, place.root, marker];
      const template = { ...asked.template, argv };
      unwrap(await managed(daemon.host, { ...asked, scoped: true, template }));
      await ended(daemon.host);
      expect(await Bun.file(marker).json()).toMatchObject({
        kind: "refused",
        error: "PRINCIPAL_DENIED",
        hasToken: false,
      });
    },
    DEADLINE,
  );
}

test(
  "a session that cannot start says why in the launcher's own words",
  async () => {
    const place = await home();
    const daemon = await boot(place);
    const asked = request(place);
    unwrap(await managed(daemon.host, { ...asked, template: { ...asked.template, adapter: "unknown" } }));
    expect((await ended(daemon.host)).reason).toContain("no adapter is named unknown");
  },
  DEADLINE,
);

test(
  "a session may ask for its program's own adapter, which its harness profile names",
  async () => {
    const place = await home();
    const profile = { provider: "cat", executable: "cat", sessions: {}, pipeAdapter: "unknown" };
    const daemon = await boot(place, { [SEATD_VARIABLE.harnessProfiles.current]: JSON.stringify([profile]) });
    const asked = request(place);
    const template = { ...asked.template, adapter: "profile" };
    const nameless = unwrap(
      await managed(daemon.host, { ...asked, template: { ...template, argv: ["/bin/echo"] } }),
    );
    expect(nameless).toMatchObject({
      status: "failed",
      reason: "no harness profile names a pipeAdapter for /bin/echo",
    });
    const named = "launch-profile";
    unwrap(await managed(daemon.host, { ...asked, launchKey: named, seat: "reader", template }));
    expect((await ended(daemon.host, named)).reason).toContain("no adapter is named unknown");
  },
  DEADLINE,
);
