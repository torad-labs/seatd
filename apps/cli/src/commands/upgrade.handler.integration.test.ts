import { afterAll, describe, expect, test } from "bun:test";
import { pictureOf } from "../adapters/host-files/_install-tree.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { systemctlCalls, systemdStandIn } from "./_systemd-stand-in.ts";
import {
  buildPicture,
  cleanUpWorld,
  installedBuild,
  keptAs,
  NEWER,
  newHome,
  OLD_BUILD,
  RELEASE_SAYS,
  releaseServer,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * `seatd upgrade` moving an installed folder to a newer release and back, against a release served over HTTP from
 * this test (_upgrade-world.ts). What is checked is the folder itself before and after: the new build whole, the old
 * one kept whole, unit files and notices left in the archive, and what the release itself is made of installed.
 */

afterAll(cleanUpWorld);

describe("a disk that refuses a full flush", () => {
  test("is named once, as a notice, and the upgrade goes on", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });
    const said = "this filesystem refused F_FULLFSYNC (errno 45)";

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
      disk: { flush: (): void => undefined, notice: (): string => said },
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({ ok: true, result: { changed: true, notice: said } });
    expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
  });
});

/** What a release does to each unit: a running daemon or web unit is restarted, a stopped one is left. */
const UNIT_OUTCOMES = [
  { unit: "seatd.service", outcome: "restarted", reason: null },
  { unit: "seatd-agy-mirror.service", outcome: "notActive", reason: null },
  { unit: "seatd-web.service", outcome: "restarted", reason: null },
];

describe("upgrading to the latest release", () => {
  test("keeps the replaced build whole and restarts only its active daemon units, never the holder", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home, { runs: installed });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({
      ok: true,
      result: {
        changed: true,
        action: "upgraded",
        from: CLI_VERSION,
        to: NEWER,
        folder: installed,
        replaced: expect.arrayContaining([{ name: "seatd-holder", was: "file", target: null }]),
        units: UNIT_OUTCOMES,
        holder: "not restarted",
      },
    });
    expect(buildPicture(installed)).toEqual({ ...installedBuild(NEWER), ...keptAs(before) });
    // Database discovery also queries the manager. Only restarts change a unit.
    const asked = (await systemctlCalls(systemd.log)).filter((call) => call.startsWith("--user restart "));
    const running = ["seatd", "seatd-web"];
    expect(asked).toEqual(running.map((unit) => `--user restart ${unit}.service`));
  });

  test("a release that adds an applet installs it, as the release lays it out, not as this seatd knows them", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER, extraApplets: ["seatd-relay"] });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(0);
    expect(buildPicture(installed)).toEqual({
      ...installedBuild(NEWER),
      "/seatd-relay": "link -> seatd",
      ...keptAs(before),
    });
  });
});

describe("--rollback after an upgrade", () => {
  test("checking creates no backup; after installation two rollbacks restore the old build and then the whole upgrade", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base, asked } = await releaseServer(home, { latest: NEWER });
    const input = { home, installed, base, systemctl: `${home}/nowhere` };
    expect(await upgrade({ ...input, mode: { kind: "check" } })).toEqual({
      exitCode: 0,
      reply: {
        ok: true,
        command: "upgrade",
        result: { current: CLI_VERSION, latest: NEWER, newer: true, recovered: null },
      },
    });
    expect(asked).toEqual(["/releases/latest"]);
    expect(buildPicture(installed)).toEqual(before);

    const empty = await upgrade({ ...input, mode: { kind: "rollback" } });
    expect(empty.exitCode).toBe(EXIT_CODE.refused);
    expect(empty.reply).toMatchObject({ ok: false, error: "NO_PREVIOUS_BUILD" });
    expect(buildPicture(installed)).toEqual(before);
    expect(asked).toEqual(["/releases/latest"]);

    const forward = await upgrade({ ...input, mode: { kind: "latest" } });
    expect(forward.exitCode).toBe(0);
    expect(forward.reply).toMatchObject({ ok: true, result: { changed: true, to: NEWER, units: null } });
    const upgraded = buildPicture(installed);
    expect(upgraded).toMatchObject(installedBuild(NEWER));

    const done = await upgrade({ ...input, mode: { kind: "rollback" } });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({
      ok: true,
      result: { changed: true, action: "rolledBack", to: OLD_BUILD },
    });
    expect(buildPicture(installed)).toEqual({ ...before, ...keptAs(installedBuild(NEWER, RELEASE_SAYS)) });

    const again = await upgrade({ ...input, mode: { kind: "rollback" } });
    expect(again.exitCode).toBe(0);
    expect(again.reply).toMatchObject({ ok: true, result: { action: "rolledBack", to: NEWER } });
    expect(buildPicture(installed)).toEqual(upgraded);
  });
});

test("an active coordinator blocks replacement before any running unit changes", async () => {
  const { home, installed, root } = newHome();
  const before = buildPicture(installed);
  const { base } = await releaseServer(home, { latest: NEWER });
  await Bun.write(`${root}/marker`, "", { createPath: true });
  const writer = Bun.listen({
    unix: `${root}/workflows.sock`,
    socket: {
      data(peer: Bun.Socket): void {
        peer.terminate();
      },
    },
  });
  try {
    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });
    expect(done.reply).toMatchObject({ ok: false, error: "DATABASE_UNKNOWN" });
    expect(buildPicture(installed)).toEqual(before);
  } finally {
    writer.stop(true);
  }
});
