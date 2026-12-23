import { afterAll, describe, expect, test } from "bun:test";
import { systemctlCalls, systemdStandIn } from "./_systemd-stand-in.ts";
import {
  buildPicture,
  cleanUpWorld,
  installedBuild,
  NEWER,
  newHome,
  releaseServer,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * Which of seatd's services `seatd upgrade` restarts once the build is replaced, asked of a stand-in systemctl, the
 * one fake: only the running daemon units that run this folder's build, the daemon first; never the holder; none
 * after one that failed; and a manager that cannot be asked, a systemctl that cannot be found where systemd booted, or
 * a unit that runs another install, is said, never passed off as done.
 */

const REFUSED_EXIT = 4;

afterAll(cleanUpWorld);

describe("the services an upgrade restarts", () => {
  test("only the running daemon units are restarted, the daemon first; the holder is never asked about", async () => {
    const { home, installed } = newHome();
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
    expect(done.reply.result).toMatchObject({
      units: [
        { unit: "seatd.service", outcome: "restarted", reason: null },
        { unit: "seatd-agy-mirror.service", outcome: "notActive", reason: null },
        { unit: "seatd-web.service", outcome: "restarted", reason: null },
        { unit: "seatd-workflows.service", outcome: "restarted", reason: null },
      ],
      holder: "not restarted",
    });
    // Database discovery also queries the manager. Only restarts change a unit.
    const asked = (await systemctlCalls(systemd.log)).filter((call) => call.startsWith("--user restart "));
    expect(asked).toEqual([
      "--user restart seatd.service",
      "--user restart seatd-web.service",
      "--user restart seatd-workflows.service",
    ]);
  });

  test("with no systemctl, the files are replaced and no unit is named", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({ ok: true, result: { changed: true, to: NEWER, units: null } });
    expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
  });
});

describe("a host systemd booted whose systemctl is not found", () => {
  test("is exit 4 DAEMON_NOT_RESTARTED, never passed off as a host with no systemd", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
      isSystemdHere: true,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      ok: false,
      error: "DAEMON_NOT_RESTARTED",
      reason: expect.stringContaining(`systemd runs here, but no systemctl was found in ${home}/nowhere`),
      result: {
        changed: true,
        units: [
          { unit: "seatd.service", outcome: "unreachable" },
          { unit: "seatd-agy-mirror.service", outcome: "notAsked" },
          { unit: "seatd-web.service", outcome: "notAsked" },
          { unit: "seatd-workflows.service", outcome: "notAsked" },
        ],
      },
    });
    expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
  });
});

describe("a daemon restart that fails", () => {
  test("is exit 4 RESTART_FAILED with the build replaced, and the gateway is not restarted onto a daemon that is down", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home, { runs: installed, failing: "seatd.service" });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      ok: false,
      error: "RESTART_FAILED",
      hint: expect.stringContaining("seatd upgrade --rollback puts the replaced build back"),
      result: {
        changed: true,
        to: NEWER,
        units: [
          { unit: "seatd.service", outcome: "failed", reason: "Job for seatd.service failed." },
          { unit: "seatd-agy-mirror.service", outcome: "notAsked", reason: "seatd.service did not restart" },
          { unit: "seatd-web.service", outcome: "notAsked", reason: "seatd.service did not restart" },
          { unit: "seatd-workflows.service", outcome: "notAsked", reason: "seatd.service did not restart" },
        ],
      },
    });
    expect(await systemctlCalls(systemd.log)).not.toContain("--user restart seatd-web.service");
    expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
  });
});

describe("a user manager that cannot be asked", () => {
  test("is exit 4 DAEMON_NOT_RESTARTED, saying the daemon still runs the old build and how to restart it", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home, { runs: installed, isUnreachable: true });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      ok: false,
      error: "DAEMON_NOT_RESTARTED",
      reason: expect.stringContaining("still runs the old build"),
      hint: expect.stringContaining("systemctl --user restart seatd"),
      result: {
        changed: true,
        units: [
          {
            unit: "seatd.service",
            outcome: "unreachable",
            reason: "Failed to connect to bus: No medium found",
          },
          { unit: "seatd-agy-mirror.service", outcome: "notAsked" },
          { unit: "seatd-web.service", outcome: "notAsked" },
          { unit: "seatd-workflows.service", outcome: "notAsked" },
        ],
      },
    });
  });
});

describe("a service that runs another install", () => {
  test("is not restarted as if upgraded: exit 4 names the folder upgraded and the program the service runs", async () => {
    const { home, installed } = newHome();
    const other = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home, { runs: other.installed });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      ok: false,
      error: "DAEMON_NOT_RESTARTED",
      reason: expect.stringContaining(`seatd.service runs ${other.installed}/seatd-daemon`),
      result: {
        units: expect.arrayContaining([
          expect.objectContaining({ unit: "seatd.service", outcome: "elsewhere" }),
        ]),
      },
    });
    expect(await systemctlCalls(systemd.log)).not.toContain("--user restart seatd.service");
  });
});
