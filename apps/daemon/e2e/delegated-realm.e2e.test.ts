import { createSeatdClient, managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_LAUNCH_SCOPED_CAPABILITY, readManagedReply } from "@seatd/protocol/managed-pipes";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { DEADLINE, managedFixture, peerSupport, ready, request } from "./_managed-pipe.ts";
import { waitUntil } from "./_real-holder.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const support = peerSupport();
const realmPolicy = { grants: [{ target: "catalog", mode: "observe", relation: "granted" }] } as const;

test(
  `only the verified owner can delegate; roles and attach tokens cannot reserve grants (${support})`,
  async () => {
    const fixture = managedFixture(cleanups);
    const place = await fixture.home();
    const daemon = await fixture.boot(place, { [SEATD_VARIABLE.roles.current]: "other" });
    const { host, socketPath } = daemon;
    const role = unwrap(
      await createSeatdClient({
        socketPath,
        token: (await Bun.file(`${place.root}/other.token`).text()).trim(),
      }),
    );
    cleanups.add(() => role.close());
    unwrap(await host.spawn({ seat: "catalog", provider: "/bin/cat", workDir: place.home, extraArgs: [] }));
    const { token } = unwrap(await host.mintAttachToken("catalog"));
    const attach = unwrap(await createSeatdClient({ socketPath, token }));
    cleanups.add(() => attach.close());
    const args = { ...request(place), scoped: true, realmPolicy } as const;
    const call = { args, read: (value: JsonValue) => readManagedReply("launch", value) };
    for (const client of [role, attach]) {
      expect(refusalOf(await client.call("managedPipe", call)).error).toBe("PRINCIPAL_DENIED");
    }
    expect(host.hasCapability(MANAGED_LAUNCH_SCOPED_CAPABILITY)).toBe(support === "live");
    unwrap(await managed(role, request(place)));
  },
  DEADLINE,
);

if (support === "live") {
  test(
    "the managed credential cannot carry its grant outside the launch",
    async () => {
      const fixture = managedFixture(cleanups);
      const place = await fixture.home();
      const { host, socketPath } = await fixture.boot(place);
      const args = { ...request(place), scoped: true, realmPolicy } as const;
      unwrap(await host.spawn({ seat: "catalog", provider: "/bin/cat", workDir: place.home, extraArgs: [] }));
      unwrap(await managed(host, args));
      const origin = await ready(host);
      const credential = (await Bun.file(`${origin.directory}.seat`).text()).trim();
      expect(refusalOf(await createSeatdClient({ socketPath, token: credential })).error).toBe(
        "PRINCIPAL_DENIED",
      );
      expect(unwrap(await managed(host, args)).binding).toEqual(origin.binding);
    },
    DEADLINE,
  );

  test(
    "a managed observer can read its grant but cannot widen it with a stronger token or a repeated launch",
    async () => {
      const fixture = managedFixture(cleanups);
      const place = await fixture.home();
      const daemon = await fixture.boot(place);
      for (const seat of ["catalog", "other"]) {
        unwrap(await daemon.host.spawn({ seat, provider: "/bin/cat", workDir: place.home, extraArgs: [] }));
      }
      const message = unwrap(await daemon.host.sendMessage({ seat: "catalog", text: "sample" }));
      const marker = `${place.home}/grant-result`;
      const probe = Bun.fileURLToPath(new URL("./_k2-realm-probe.ts", import.meta.url));
      const original = request(place);
      const argv = [
        process.execPath,
        probe,
        place.root,
        place.home,
        marker,
        "other",
        "catalog",
        "writer",
        message.messageId,
      ];
      const launch = {
        ...original,
        scoped: true,
        template: { ...original.template, argv },
        realmPolicy,
      } as const;
      unwrap(await managed(daemon.host, launch));
      await waitUntil(() => Bun.file(marker).exists(), "managed observer's response");
      expect(await Bun.file(marker).json()).toMatchObject({
        listed: { ok: true, result: { seats: [expect.objectContaining({ seat: "catalog" })] } },
        childRead: { ok: false, realmRefusal: { target: "writer", requiredMode: "observe" } },
        observeRead: { ok: true },
        observeKill: {
          ok: false,
          realmRefusal: { target: "catalog", requiredMode: "exclusive", howToGrant: expect.any(String) },
        },
        siblingRead: { ok: false, realmRefusal: { target: "other", requiredMode: "observe" } },
        fleetVerify: { ok: false, error: "PRINCIPAL_DENIED" },
      });
      const widened = await managed(daemon.host, {
        ...launch,
        realmPolicy: { grants: [{ target: "catalog", mode: "exclusive" }] },
      });
      expect(refusalOf(widened).reason).toBe("launch key conflict");
    },
    DEADLINE,
  );
} else {
  test(
    `${support} peer identification refuses delegated admission without reserving the launch`,
    async () => {
      const fixture = managedFixture(cleanups);
      const place = await fixture.home();
      const { host } = await fixture.boot(place);
      const args = { ...request(place), scoped: true, realmPolicy } as const;
      const call = { args, read: (value: JsonValue) => readManagedReply("launch", value) };
      expect(refusalOf(await host.call("managedPipe", call)).error).toBe("PRINCIPAL_DENIED");
      expect((await managed(host, args)).ok).toBe(false);
      expect(unwrap(await host.list()).seats.map((row) => row.seat)).not.toContain("writer");
      unwrap(await managed(host, request(place)));
    },
    DEADLINE,
  );
}
