import { afterAll, expect, test } from "bun:test";
import { buildScript, makeInstalled, pictureOf } from "../adapters/host-files/_install-tree.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import {
  buildPicture,
  cleanUpWorld,
  installedBuild,
  keptAs,
  newHome,
  PLATFORM,
  releaseServer,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * `seatd upgrade` where the installed build is of another platform than the machine: an Intel one on Apple silicon, which
 * Rosetta 2 runs (issue 541). The machine's own build of the same version is a change, or nothing ever moves it back.
 */

afterAll(cleanUpWorld);

const OTHER = "darwin-x86_64";
const MOVE: { readonly from: string; readonly to: string } = { from: OTHER, to: PLATFORM };
const OLDER = "0.0.2";

for (const mode of [{ kind: "latest" }, { kind: "to", version: CLI_VERSION }] as const) {
  test(`a build of another platform is replaced by the machine's own of the same version (${mode.kind}), and is kept for a rollback`, async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base, asked } = await releaseServer(home, { latest: CLI_VERSION });

    const done = await upgrade({
      mode,
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
      builtPlatform: OTHER,
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({
      ok: true,
      result: { changed: true, from: CLI_VERSION, to: CLI_VERSION, platform: MOVE },
    });
    expect(asked).toContain(`/releases/download/v${CLI_VERSION}/seatd-${CLI_VERSION}-${PLATFORM}.tar.gz`);
    expect(buildPicture(installed)).toEqual({ ...installedBuild(CLI_VERSION), ...keptAs(before) });
  });
}

test("putting a build of another platform back says so, though both are of one version", async () => {
  const { home, installed } = newHome();
  makeInstalled(`${installed}/.seatd-previous`, {
    executable: buildScript(CLI_VERSION, { host: { platform: "darwin", arch: "x64" } }),
    library: "the other platform's",
  });

  const done = await upgrade({
    mode: { kind: "rollback" },
    home,
    installed,
    base: "",
    systemctl: `${home}/nowhere`,
  });

  expect(done).toMatchObject({
    exitCode: 0,
    reply: {
      result: {
        action: "rolledBack",
        from: CLI_VERSION,
        to: CLI_VERSION,
        platform: { from: PLATFORM, to: OTHER },
      },
    },
  });
});

test("a build of another platform is named by --check, which changes nothing", async () => {
  const { home, installed } = newHome();
  const before = pictureOf(installed);
  const { base } = await releaseServer(home, { latest: CLI_VERSION });

  const done = await upgrade({
    mode: { kind: "check" },
    home,
    installed,
    base,
    systemctl: `${home}/nowhere`,
    builtPlatform: OTHER,
  });

  expect(done).toMatchObject({
    exitCode: 0,
    reply: { result: { current: CLI_VERSION, latest: CLI_VERSION, newer: false, platform: MOVE } },
  });
  expect(buildPicture(installed)).toEqual(before);
});

test("a build of another platform is not moved back to an older release to change its platform", async () => {
  const { home, installed } = newHome();
  const before = pictureOf(installed);
  const { base } = await releaseServer(home, { latest: OLDER });

  const done = await upgrade({
    mode: { kind: "latest" },
    home,
    installed,
    base,
    systemctl: `${home}/nowhere`,
    builtPlatform: OTHER,
  });

  expect(done).toMatchObject({ exitCode: 0, reply: { result: { changed: false, target: OLDER } } });
  expect(buildPicture(installed)).toEqual(before);
});
