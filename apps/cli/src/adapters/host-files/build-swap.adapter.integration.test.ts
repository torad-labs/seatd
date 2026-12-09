import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { APPLETS, buildScript, makeInstalled, pictureOf } from "./_install-tree.ts";
import {
  completeSwap,
  JOURNAL_FILE,
  placeName,
  prepareSwap,
  recoverSwap,
  type Swap,
  writeJournal,
} from "./build-swap.adapter.ts";
import { openStaging, sweepStaging } from "./install-folder.adapter.ts";

/*
 * A swap cut off at each of its steps, as a kill, a crash or a power cut leaves it: the folder must hold the old build
 * or the new one, whole, and the next run must settle it from the journal, undoing a swap that was placing names and
 * finishing one that was keeping the old build. A swap whose placing fails part way, and whose undoing fails too, keeps
 * the old build whole until a later run can put it back.
 */

const NAMES: readonly string[] = ["libseatd_screen.so", "seatd", ...APPLETS];
const folders: string[] = [];

afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** An installed folder of build A, with build B ready in a swap's private folder, and the swap prepared. */
function preparedSwap(): {
  readonly folder: string;
  readonly staging: string;
  readonly swap: Swap;
  readonly before: Readonly<Record<string, string>>;
} {
  const home = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-swap-${crypto.randomUUID()}`;
  folders.push(home);
  const folder = `${home}/seatd`;
  makeInstalled(folder, { executable: buildScript("1.0.0"), library: "library A", copies: ["seatd-holder"] });
  const before = pictureOf(folder);
  const staging = openStaging(folder);
  if (!staging.ok) {
    throw new Error(staging.error.reason);
  }
  makeInstalled(`${staging.value}/next`, { executable: buildScript("2.0.0"), library: "library B" });
  const swap = prepareSwap({
    folder,
    staging: staging.value,
    ready: { folder: `${staging.value}/next`, names: NAMES },
    action: "upgraded",
    from: "1.0.0",
    to: "2.0.0",
    databaseSchema: 7,
  });
  if (!swap.ok) {
    throw new Error(swap.error.reason);
  }
  return { folder, staging: staging.value, swap: swap.value, before };
}

/** What a folder holds of its build, the swap's own files left out, which must all be gone once it is settled. */
function leftovers(folder: string): readonly string[] {
  return readdirSync(folder).filter((name) => name.startsWith(".seatd-upgrade"));
}

describe("a swap cut off while placing names", () => {
  test.each(NAMES.map((_name, index) => [index]))(
    "after %i names is undone: the old build is back whole",
    (placed) => {
      const { folder, swap, before } = preparedSwap();
      writeJournal(swap, "placing");
      for (const entry of swap.journal.names.slice(0, placed)) {
        placeName(swap, entry.name);
      }

      expect(recoverSwap(folder)).toEqual({
        ok: true,
        value: { kind: "undone", from: "1.0.0", to: "2.0.0" },
      });
      expect(pictureOf(folder)).toEqual(before);
      expect(leftovers(folder)).toEqual([]);
    },
  );

  test("after every name, before the journal moved on, is undone too", () => {
    const { folder, swap, before } = preparedSwap();
    writeJournal(swap, "placing");
    for (const entry of swap.journal.names) {
      placeName(swap, entry.name);
    }

    expect(recoverSwap(folder)).toMatchObject({ ok: true, value: { kind: "undone" } });
    expect(pictureOf(folder)).toEqual(before);
  });

  test("before its journal was written leaves no journal: the build in place is untouched and its folder is swept", () => {
    const { folder, before } = preparedSwap();

    expect(recoverSwap(folder)).toEqual({ ok: true, value: undefined });
    sweepStaging(folder);
    expect(pictureOf(folder)).toEqual(before);
  });
});

describe("a swap cut off while keeping the old build", () => {
  test("half way through moving the kept build is finished: the new build in place, the old one kept", () => {
    const { folder, staging, swap, before } = preparedSwap();
    makeInstalled(`${folder}/.seatd-previous`, {
      executable: buildScript("0.9.0"),
      library: "library older",
    });
    writeJournal(swap, "placing");
    for (const entry of swap.journal.names) {
      placeName(swap, entry.name);
    }
    writeJournal(swap, "keeping");
    renameSync(`${folder}/.seatd-previous`, `${staging}/discarded-cut`);

    expect(recoverSwap(folder)).toEqual({
      ok: true,
      value: { kind: "finished", from: "1.0.0", to: "2.0.0" },
    });
    const after = pictureOf(folder);
    expect(after["/seatd"]).toBe(`file 755: ${buildScript("2.0.0")}`);
    expect(after["/.seatd-previous/seatd"]).toBe(before["/seatd"]);
    expect(after["/.seatd-previous/seatd-holder"]).toBe(before["/seatd-holder"]);
    expect(after["/.seatd-previous/.database-schema"]).toBe("file 644: 7\n");
    expect(leftovers(folder)).toEqual([]);
  });
});

describe("a swap whose placing fails", () => {
  test("puts back what it placed with renames alone, and the folder holds the old build", () => {
    const { folder, staging, swap, before } = preparedSwap();
    rmSync(`${staging}/next/seatd`);

    const done = completeSwap(swap);

    expect(done).toMatchObject({ ok: false, error: { code: "INSTALL_FAILED" } });
    expect(pictureOf(folder)).toEqual(before);
    expect(leftovers(folder)).toEqual([]);
  });

  test("and whose putting back fails too keeps the old build whole, with the journal, until a later run puts it back", () => {
    const { folder, staging, swap, before } = preparedSwap();
    // A folder where `seatd` was: renaming a file over it fails, both ways.
    rmSync(`${folder}/seatd`);
    mkdirSync(`${folder}/seatd/blocked`, { recursive: true });

    const done = completeSwap(swap);

    expect(done).toMatchObject({ ok: false, error: { code: "INSTALL_INTERRUPTED" } });
    expect(readdirSync(folder)).toContain(JOURNAL_FILE);
    expect(pictureOf(`${staging}/kept`)).toMatchObject({
      "/seatd": before["/seatd"],
      "/libseatd_screen.so": before["/libseatd_screen.so"],
    });
    rmSync(`${folder}/seatd`, { recursive: true });

    expect(recoverSwap(folder)).toMatchObject({ ok: true, value: { kind: "undone" } });
    expect(pictureOf(folder)).toEqual(before);
    expect(leftovers(folder)).toEqual([]);
  });
});
