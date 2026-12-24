import { afterAll, describe, expect, test } from "bun:test";
import { pictureOf, removeEntry, setFolderMode } from "../adapters/host-files/_install-tree.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import { systemctlCalls, systemdStandIn } from "./_systemd-stand-in.ts";
import {
  buildPicture,
  cleanUpWorld,
  NEWER,
  newHome,
  releaseServer,
  type UpgradeRun,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * When `seatd upgrade` changes nothing: an archive that does not match its checksum, a build that does not run here or
 * whose library does not load, a folder it cannot write or that is not an install, a release base that is not https,
 * or a release that is already installed. Each leaves the installed folder as it was and restarts nothing.
 */

const REFUSED_EXIT = 4;
const READ_ONLY_FOLDER = 0o555;
const WRITABLE_FOLDER = 0o755;

afterAll(cleanUpWorld);

const INVALID_RELEASES = [
  [
    "an archive whose checksum does not match",
    { isChecksumWrong: true },
    "CHECKSUM_MISMATCH",
    "nothing was replaced",
  ],
  [
    "a build that does not run here",
    { isBroken: true },
    "RELEASE_INVALID",
    "does not run here: it exited 1: version GLIBC_2.99 not found",
  ],
  [
    "a build whose screen library does not load",
    { says: { schema: 1, loads: false } },
    "RELEASE_INVALID",
    "libseatd_screen.so: cannot open shared object file",
  ],
  [
    "a build that cannot say whether its library loads",
    { says: { schema: 1 } },
    "RELEASE_INVALID",
    "predates seatd upgrade",
  ],
] as const;

test("failed archive validation identifies the defect without installing or restarting a service", async () => {
  for (const [issue, shape, code, said] of INVALID_RELEASES) {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER, ...shape });
    const systemd = await systemdStandIn(home, { runs: installed });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode, issue).toBe(REFUSED_EXIT);
    expect(done.reply, issue).toMatchObject({ ok: false, error: code });
    expect(String(done.reply.reason), issue).toContain(said);
    expect(buildPicture(installed), issue).toEqual(before);
    expect(
      (await systemctlCalls(systemd.log)).filter((call) => call.includes("restart")),
      issue,
    ).toEqual([]);
  }
});

test("an insecure source is refused before fetch and an insecure redirect before install", async () => {
  const { home, installed } = newHome();
  const before = pictureOf(installed);
  const latest = (source: string): Promise<UpgradeRun> =>
    upgrade({ mode: { kind: "latest" }, home, installed, base: source, systemctl: `${home}/nowhere` });
  const direct = await latest("http://releases.example/seatd");
  expect(direct.exitCode).toBe(REFUSED_EXIT);
  expect(direct.reply).toMatchObject({ ok: false, error: "RELEASE_URL_REFUSED" });
  expect(buildPicture(installed)).toEqual(before);
  const { base } = await releaseServer(home, {
    latest: NEWER,
    archiveRedirect: "http://objects.example/seatd.tar.gz",
  });
  const done = await latest(base);
  expect(done.exitCode).toBe(REFUSED_EXIT);
  expect(done.reply).toMatchObject({
    ok: false,
    error: "RELEASE_UNREACHABLE",
    reason: expect.stringContaining("redirects to http://objects.example/seatd.tar.gz, which is not https"),
  });
  expect(buildPicture(installed)).toEqual(before);
});

// Root may write a folder whatever its mode says, so only another user's run can show this refusal.
describe.skipIf(process.getuid?.() === 0)("a folder that cannot be written", () => {
  test("is NOT_WRITABLE before anything is fetched, and is as it was", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base, asked } = await releaseServer(home, { latest: NEWER });
    setFolderMode(installed, READ_ONLY_FOLDER);
    let done: UpgradeRun;
    try {
      done = await upgrade({
        mode: { kind: "latest" },
        home,
        installed,
        base,
        systemctl: `${home}/nowhere`,
      });
    } finally {
      setFolderMode(installed, WRITABLE_FOLDER);
    }

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({ ok: false, error: "NOT_WRITABLE" });
    expect(pictureOf(installed)).toEqual(before);
    expect(asked).toEqual([]);
  });
});

describe("a folder that is not an install", () => {
  test("a lone seatd with no library beside it is NOT_INSTALLED, and nothing is made beside it", async () => {
    const { home, installed } = newHome();
    removeEntry(`${installed}/libseatd_screen.so`);
    const before = pictureOf(installed);
    const { base, asked } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({ ok: false, error: "NOT_INSTALLED" });
    expect(String(done.reply.reason)).toContain("holds no libseatd_screen.so beside seatd");
    expect(pictureOf(installed)).toEqual(before);
    expect(asked).toEqual([]);
  });
});

describe("nothing to do", () => {
  test("a latest release that is the version installed changes nothing and exits 0", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base, asked } = await releaseServer(home, { latest: CLI_VERSION });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({
      ok: true,
      result: { changed: false, current: CLI_VERSION, target: CLI_VERSION },
    });
    expect(buildPicture(installed)).toEqual(before);
    expect(asked).toEqual(["/releases/latest"]);
  });
});
