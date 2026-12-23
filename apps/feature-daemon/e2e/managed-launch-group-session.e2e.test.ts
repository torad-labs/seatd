import { managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { MANAGED_UNKNOWN_LAUNCH, type ManagedRequest } from "@seatd/protocol/managed-pipes";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { DEADLINE, launchKey, ready, settle } from "./_managed-pipe.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "./_plain-daemon.ts";

/*
 * A managed session's group where the host keeps no grouping of processes: always on macOS, and here on Linux too, by
 * a daemon that finds no user bus. The session is in its group and can be read there. The group holds no cap, and
 * seatd says so to whoever asks for one.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TEST_MS = 60_000;
const GROUP = "batch-nightly";
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
/** The user's runtime folder is one with no bus in it, which leaves a daemon on Linux without systemd. */
function settingsAt(place: PlainPlace): Readonly<Record<string, string>> {
  return Object.fromEntries([
    [SEATD_VARIABLE.managedLauncher.current, LAUNCHER],
    [SEATD_VARIABLE.allowUncapped.current, "1"],
    ["XDG_RUNTIME_DIR", place.home],
    ["DBUS_SESSION_BUS_ADDRESS", ""],
  ]);
}

async function home(): Promise<PlainPlace> {
  const place = await plainPlace("private");
  cleanups.add(() => removePlace(place));
  return place;
}
async function boot(place: PlainPlace): Promise<PlainDaemon> {
  const daemon = await bootPlainDaemon(place, settingsAt(place));
  cleanups.add(() => daemon.close());
  return daemon;
}
function launchIn(place: PlainPlace, group: string): Extract<ManagedRequest, { op: "launch" }> {
  return {
    op: "launch",
    launchKey,
    session: "run-a:writer",
    seat: "writer",
    group,
    template: { id: "cat", workspace: "shared", cwd: place.home, argv: ["/bin/cat"], adapter: "raw" },
  };
}

test(
  "a session is read in its group, also once another daemon has adopted it, and the group takes no cap",
  async () => {
    const place = await home();
    const first = await boot(place);
    expect(await first.host.groupSet(GROUP, { memoryMax: "2G" })).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("cannot hold a cap for a group") },
    });
    unwrap(await managed(first.host, launchIn(place, GROUP)));
    await ready(first.host);
    const { seats } = unwrap(await first.host.groupStatus(GROUP));
    expect(seats).toMatchObject([{ seat: "writer", group: GROUP }]);
    await first.kill();
    const { host } = await boot(place);
    const { episode } = await ready(host);
    expect(unwrap(await host.groupStatus(GROUP)).seats).toEqual(seats);
    await settle(host, episode);
  },
  TEST_MS,
);

test(
  "a group that is not one is refused before anything is reserved",
  async () => {
    const place = await home();
    const { host } = await boot(place);
    for (const group of ["Batch", "a--b", ""]) {
      expect(await managed(host, launchIn(place, group))).toMatchObject({
        ok: false,
        error: { kind: "refused", reason: expect.stringContaining("is not lower-case letters") },
      });
    }
    expect(await managed(host, { op: "inspect", launchKey })).toMatchObject({
      ok: false,
      error: { reason: MANAGED_UNKNOWN_LAUNCH },
    });
  },
  DEADLINE,
);
