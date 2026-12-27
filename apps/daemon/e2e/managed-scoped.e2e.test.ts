import type { ClientFailure } from "@seatd/client/client-failure";
import { createSeatdClient, managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
  MANAGED_UNKNOWN_LAUNCH,
  type ManagedLaunch,
  readManagedReply,
} from "@seatd/protocol/managed-pipes";
import type { Result } from "@seatd/protocol/protocol-result";
import { ROOT_FILE } from "@seatd/protocol/root-folder";
import { sqliteLaunchers } from "#adapters/sqlite/launcher.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import {
  ASSIGN,
  applied,
  BUNDLE,
  DEADLINE,
  input,
  launchKey,
  managedFixture,
  peer,
  peerSupport,
  ready,
  request,
  settle,
} from "./_managed-pipe.ts";
import type { PlainDaemon, PlainPlace } from "./_plain-daemon.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const { home, boot } = managedFixture(cleanups);

const support = peerSupport();

async function scopedAdmission(): Promise<{
  first: PlainDaemon;
  place: PlainPlace;
  plain: ReturnType<typeof request>;
  asked: ReturnType<typeof request>;
  numeric: ReturnType<typeof peer>;
  raw: Result<ManagedLaunch, ClientFailure>;
}> {
  const place = await home();
  const first = await boot(place);
  const { host } = first;
  const plain = request(place);
  const asked = { ...plain, scoped: true } as const;
  const numeric = { ...peer(process.pid), numeric: true } as const;
  expect(host.hasCapability(MANAGED_LAUNCH_SCOPED_CAPABILITY)).toBe(support === "live");
  expect(unwrap(await managed(host, numeric)).isAllowed).toBe(support === "legacy");
  const raw = await host.call("managedPipe", {
    args: asked,
    read: (value: JsonValue) => readManagedReply("launch", value),
  });
  return { first, place, plain, asked, numeric, raw };
}

if (support === "live") {
  test(
    "a scoped admission survives adoption, refuses its seat credential and never downgrades a retry",
    async () => {
      const { first, place, plain, asked, numeric, raw } = await scopedAdmission();
      expect(unwrap(raw)).toMatchObject({ scoped: true });
      unwrap(await managed(first.host, asked));
      const origin = await ready(first.host);
      expect(refusalOf(await managed(first.host, plain)).reason).toBe("launch key conflict");
      using opened = openSeatdDatabase({ path: `${place.root}/${ROOT_FILE.database}` });
      const row = sqliteLaunchers(opened.database).get(origin.seat);
      const lineage = row?.lineage;
      if (lineage === undefined) {
        throw new Error("missing scoped launcher identity");
      }
      if (row === undefined || row.childPid === null || row.launcherPid === null) {
        throw new Error("missing scoped processes");
      }
      const child = peer(row.childPid);
      expect(unwrap(await managed(first.host, peer(row.launcherPid))).isAllowed).toBe(false);
      expect(unwrap(await managed(first.host, child)).isAllowed).toBe(false);
      expect(origin.binding).toEqual({
        launch: lineage.launch,
        realm: { ...lineage.realm },
        child: lineage.child,
        generation: origin.generation,
      });
      const token = (await Bun.file(`${origin.directory}.seat`).text()).trim();
      expect((await createSeatdClient({ socketPath: first.socketPath, token })).ok).toBe(false);
      unwrap(await managed(first.host, BUNDLE));
      unwrap(await managed(first.host, { ...ASSIGN, episode: origin.episode }));
      unwrap(await managed(first.host, input(origin)));
      expect(await applied(first.host)).toBe("applied");
      await first.kill();
      const second = await boot(place);
      const next = await ready(second.host);
      expect(next.binding).toEqual(origin.binding);
      expect(unwrap(await managed(second.host, numeric)).isAllowed).toBe(false);
      expect(unwrap(await managed(second.host, child)).isAllowed).toBe(false);
      expect(next.episode).not.toBe(origin.episode);
      expect((await createSeatdClient({ socketPath: second.socketPath, token })).ok).toBe(false);
      expect(unwrap(await managed(second.host, input(next))).receipt?.outcome).toBe("applied");
      await settle(second.host, next.episode);
      expect(unwrap(await managed(second.host, child)).isAllowed).toBe(false);
    },
    DEADLINE,
  );
} else {
  test(
    `${support} peers reject scoped admission without reserving the key for an ordinary launch`,
    async () => {
      const { first, plain, raw } = await scopedAdmission();
      const { host } = first;
      expect(refusalOf(raw)).toEqual({
        error: "BACKEND_DENIED",
        reason: "scoped launch requires live socket peer identification",
      });
      const inspected = await managed(host, { op: "inspect", launchKey });
      expect(refusalOf(inspected).reason).toBe(MANAGED_UNKNOWN_LAUNCH);
      const receipt = unwrap(await managed(host, plain));
      const origin = await ready(host);
      expect(origin.directory).toBe(receipt.directory);
      expect(origin.binding).toBeUndefined();
    },
    DEADLINE,
  );
}
