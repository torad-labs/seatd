import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { buildScript, makeInstalled } from "./_install-tree.ts";
import { ownInstall } from "./install-folder.adapter.ts";
import { readyKept } from "./release-unpack.adapter.ts";

/*
 * The installed folder as `seatd upgrade` finds it from the running executable: the real folder behind every link a
 * person runs it through, since that is the folder a swap changes; and a kept build that cannot be made ready is a
 * refusal that names why, never a thrown error.
 */

const folders: string[] = [];

afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function newFolder(): string {
  const folder = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-install-${crypto.randomUUID()}`;
  folders.push(folder);
  mkdirSync(folder, { recursive: true });
  return folder;
}

describe("the folder the running seatd is in", () => {
  test("is the real folder behind a link on the PATH and a linked folder, with seatd in it", () => {
    const home = newFolder();
    makeInstalled(`${home}/lib/seatd`, { executable: buildScript("1.0.0"), library: "library" });
    symlinkSync(`${home}/lib`, `${home}/linked-lib`);
    mkdirSync(`${home}/bin`);
    symlinkSync(`${home}/linked-lib/seatd/seatd`, `${home}/bin/seatd`);

    // The temporary folder may itself be reached through a link, as macOS's /var is.
    const real = realpathSync(home);
    expect(ownInstall(`${home}/bin/seatd`)).toEqual({
      ok: true,
      value: { folder: `${real}/lib/seatd`, executable: `${real}/lib/seatd/seatd` },
    });
  });

  test("is the applet's folder when run through an applet, and no install when the program is not seatd, as bun running the source", () => {
    const home = newFolder();
    makeInstalled(`${home}/lib/seatd`, { executable: buildScript("1.0.0"), library: "library" });

    expect(ownInstall(`${home}/lib/seatd/seat`)).toMatchObject({ ok: true });
    expect(ownInstall(process.execPath)).toMatchObject({ ok: false });
  });
});

describe("a kept build that cannot be made ready", () => {
  test("is INSTALL_FAILED with the reason, and nothing thrown", () => {
    const home = newFolder();
    makeInstalled(`${home}/previous`, { executable: buildScript("1.0.0"), library: "library" });
    mkdirSync(`${home}/staging/next`, { recursive: true });

    expect(readyKept(`${home}/staging`, `${home}/previous`)).toMatchObject({
      ok: false,
      error: { code: "INSTALL_FAILED", reason: expect.stringContaining("cannot be made ready") },
    });
  });
});
