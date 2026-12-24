import { afterAll, describe, expect, test } from "bun:test";
import { pictureOf } from "../adapters/host-files/_install-tree.ts";
import { holdLockInAnotherProcess } from "../adapters/sqlite/_database-file.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import type { UpgradeMode } from "../cli/upgrade-command.policy.ts";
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
 * Who may change an installed folder: one `seatd upgrade` at a time, a lock a dead run left never blocking the next,
 * and never a folder another program installed and updates (`.managed-by`), which is left to that program in every
 * mode, with nothing in it changed.
 */

const REFUSED_EXIT = 4;
const LONG_NAME = 1000;
const MOST_PRINTED = 200;

afterAll(cleanUpWorld);

test("after the lock holder dies only one upgrade can take over the folder and finish", async () => {
  const { home, installed } = newHome();
  const gate = Promise.withResolvers<void>();
  const server = await releaseServer(home, { latest: NEWER, gate: gate.promise });
  const input = {
    mode: { kind: "latest" },
    home,
    installed,
    base: server.base,
    systemctl: `${home}/nowhere`,
  } as const;
  const holder = await holdLockInAnotherProcess(`${installed}/.seatd-upgrade.lock`);
  try {
    const before = buildPicture(installed);
    expect(await upgrade(input)).toMatchObject({
      exitCode: REFUSED_EXIT,
      reply: { ok: false, error: "UPGRADE_RUNNING" },
    });
    expect(buildPicture(installed)).toEqual(before);
  } finally {
    await holder.kill();
  }

  const first = upgrade(input);
  await Promise.race([server.archiveAsked, first]);
  try {
    const waiting = buildPicture(installed);
    expect(await upgrade(input)).toMatchObject({
      exitCode: REFUSED_EXIT,
      reply: { ok: false, error: "UPGRADE_RUNNING" },
    });
    expect(buildPicture(installed)).toEqual(waiting);
  } finally {
    gate.resolve();
  }
  expect((await first).exitCode).toBe(0);
  expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
});

test("a managed install refuses every upgrade mode without changing files, but --check still reports the latest release", async () => {
  const { home, installed } = newHome();
  await Bun.write(`${installed}/.managed-by`, "Splice\nsplice update seatd\n");
  const before = pictureOf(installed);
  const { base } = await releaseServer(home, { latest: NEWER });
  const modes: readonly UpgradeMode[] = [
    { kind: "latest" },
    { kind: "to", version: NEWER },
    { kind: "rollback" },
    { kind: "check" },
  ];
  const replies = new Map<string, unknown>();
  for (const mode of modes) {
    const done = await upgrade({ mode, home, installed, base, systemctl: `${home}/nowhere` });

    expect(done.exitCode, mode.kind).toBe(REFUSED_EXIT);
    expect(done.reply, mode.kind).toMatchObject({
      ok: false,
      error: "MANAGED_INSTALL",
      reason:
        "this seatd is installed and updated by Splice; update it with `splice update seatd`; nothing was replaced",
      hint: expect.stringContaining("install it on its own"),
    });
    expect(pictureOf(installed), mode.kind).toEqual(before);
    replies.set(mode.kind, done.reply);
  }
  expect(replies.get("check")).toMatchObject({
    result: { current: CLI_VERSION, latest: NEWER, newer: true },
  });
});

describe("a marker's words", () => {
  test("are printed bounded and without control characters; an empty marker still manages", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });
    await Bun.write(`${installed}/.managed-by`, `Evil\u001b]0;x\u0007\u202eName${"y".repeat(LONG_NAME)}\n`);
    const hostile = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });
    await Bun.write(`${installed}/.managed-by`, "");

    const empty = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    const reason = String(hostile.reply.reason);
    expect(reason).toStartWith(
      `this seatd is installed and updated by Evil]0;xName${"y".repeat(MOST_PRINTED - "Evil]0;xName".length)};`,
    );
    expect(empty.reply).toMatchObject({
      error: "MANAGED_INSTALL",
      reason: expect.stringContaining("marked as installed and updated by another program"),
    });
  });
});
