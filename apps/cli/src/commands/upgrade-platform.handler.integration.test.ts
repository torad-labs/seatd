import { afterAll, expect, test } from "bun:test";
import { buildScript, pictureOf } from "../adapters/host-files/_install-tree.ts";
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

test("--check advertises a same-version platform change that --rollback reverses and --to reapplies", async () => {
  const { home, installed } = newHome();
  const other = buildScript(CLI_VERSION, { host: { platform: "darwin", arch: "x64" } });
  await Bun.write(`${installed}/seatd`, other);
  const before = pictureOf(installed);
  const { base, asked } = await releaseServer(home, { latest: CLI_VERSION });
  const input = { home, installed, base, systemctl: `${home}/nowhere` };
  const foreign = { ...input, builtPlatform: OTHER };
  const checked = await upgrade({ ...foreign, mode: { kind: "check" } });
  expect(checked).toMatchObject({
    exitCode: 0,
    reply: { result: { current: CLI_VERSION, latest: CLI_VERSION, newer: false, platform: MOVE } },
  });
  expect(buildPicture(installed)).toEqual(before);
  expect(asked).toEqual(["/releases/latest"]);

  const native = { ...installedBuild(CLI_VERSION), ...keptAs(before) };
  const moved = {
    exitCode: 0,
    reply: { ok: true, result: { changed: true, from: CLI_VERSION, to: CLI_VERSION, platform: MOVE } },
  };
  const archive = `/releases/download/v${CLI_VERSION}/seatd-${CLI_VERSION}-${PLATFORM}.tar.gz`;
  expect(await upgrade({ ...foreign, mode: { kind: "latest" } })).toMatchObject(moved);
  expect(asked).toContain(archive);
  expect(buildPicture(installed)).toEqual(native);

  const back = await upgrade({ ...input, mode: { kind: "rollback" } });
  expect(back).toMatchObject({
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
  expect(buildPicture(installed)).toEqual({ ...before, ...keptAs(installedBuild(CLI_VERSION)) });

  const priorRequests = asked.length;
  expect(await upgrade({ ...foreign, mode: { kind: "to", version: CLI_VERSION } })).toMatchObject(moved);
  expect(asked.slice(priorRequests)).toContain(archive);
  expect(buildPicture(installed)).toEqual(native);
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
