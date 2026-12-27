import { managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { DEADLINE, managedFixture, peerSupport, request } from "./_managed-pipe.ts";
import { waitUntil } from "./_real-holder.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

test(
  "a managed observer can read its grant but cannot widen it with a stronger token or a repeated launch",
  async () => {
    if (peerSupport() !== "live") {
      return;
    }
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
      realmPolicy: { grants: [{ target: "catalog", mode: "observe", relation: "granted" }] },
    } as const;
    unwrap(await managed(daemon.host, launch));
    await waitUntil(() => Bun.file(marker).exists(), "managed observer's response");
    expect(await Bun.file(marker).json()).toMatchObject({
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
    expect(widened.ok).toBe(false);
  },
  DEADLINE,
);
