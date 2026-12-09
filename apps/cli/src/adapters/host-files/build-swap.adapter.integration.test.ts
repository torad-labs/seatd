import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import type { DatabaseState } from "../../upgrade/database-guard.policy.ts";
import { APPLETS, buildScript, makeInstalled, pictureOf } from "./_install-tree.ts";
import {
  completeSwap,
  JOURNAL_FILE,
  moveJournal,
  placeName,
  prepareSwap,
  type Swap,
} from "./build-swap.adapter.ts";
import { openStaging, sweepStaging } from "./install-folder.adapter.ts";
import { recoverSwap } from "./swap-recovery.adapter.ts";

/*
 * A swap cut off at each of its steps, as a kill, a crash or a power cut leaves it: the folder must hold the old build
 * or the new one, whole, and the next run must settle it from the journal the way the database allows: back to the old
 * build while it opens the database, on to the new one once a daemon of the new build moved the database past the old,
 * and neither way, with nothing touched, when neither build is known to open it or it cannot be read. A swap whose
 * placing fails part way, and whose undoing fails too, keeps the old build whole until a later run can put it back.
 */

const NAMES: readonly string[] = ["libseatd_screen.so", "seatd", ...APPLETS];
/** The schema build A opens; B opens one more, as a release that adds a migration. */
const A_OPENS = 7;
const B_OPENS = 8;
const PAST_BOTH = 9;
const NO_DATABASE: DatabaseState = { kind: "absent" };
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
    fromOpens: A_OPENS,
    toOpens: B_OPENS,
    keptOpens: A_OPENS,
  });
  if (!swap.ok) {
    throw new Error(swap.error.reason);
  }
  return { folder, staging: staging.value, swap: swap.value, before };
}

/** A swap cut off with its "placing" journal in place and its first `placed` names placed. */
function cutOff(placed: number): ReturnType<typeof preparedSwap> {
  const prepared = preparedSwap();
  moveJournal(prepared.swap, "placing");
  for (const entry of prepared.swap.journal.names.slice(0, placed)) {
    placeName(prepared.swap, entry.name);
  }
  return prepared;
}

/** What a folder holds of the swap's own files, which must all be gone once it is settled. */
function leftovers(folder: string): readonly string[] {
  return readdirSync(folder).filter((name) => name.startsWith(".seatd-upgrade"));
}

function at(schema: number): () => Promise<DatabaseState> {
  return () => Promise.resolve({ kind: "at", schema });
}

describe("a swap cut off while placing names, over a database the old build opens", () => {
  test.each(NAMES.map((_name, index) => [index]))(
    "after %i names is undone: the old build is back whole",
    async (placed) => {
      const { folder, before } = cutOff(placed);

      expect(await recoverSwap(folder, { database: at(A_OPENS) })).toEqual({
        ok: true,
        value: { kind: "undone", from: "1.0.0", to: "2.0.0" },
      });
      expect(pictureOf(folder)).toEqual(before);
      expect(leftovers(folder)).toEqual([]);
    },
  );

  test("after every name, before the journal moved on, is undone too, and so it is with no database yet", async () => {
    const { folder, before } = cutOff(NAMES.length);

    expect(await recoverSwap(folder, { database: () => Promise.resolve(NO_DATABASE) })).toMatchObject({
      ok: true,
      value: { kind: "undone" },
    });
    expect(pictureOf(folder)).toEqual(before);
  });

  test("before its journal was written leaves no journal: the build in place is untouched and its folder is swept", async () => {
    const { folder, before } = preparedSwap();

    expect(await recoverSwap(folder, { database: at(A_OPENS) })).toEqual({ ok: true, value: undefined });
    sweepStaging(folder);
    expect(pictureOf(folder)).toEqual(before);
  });
});

describe("a swap cut off while placing names, once a daemon of the new build moved the database past the old", () => {
  test.each(NAMES.map((_name, index) => [index]))(
    "after %i names is finished: the new build in place whole, the old one kept",
    async (placed) => {
      const { folder, before } = cutOff(placed);

      expect(await recoverSwap(folder, { database: at(B_OPENS) })).toEqual({
        ok: true,
        value: { kind: "finished", from: "1.0.0", to: "2.0.0" },
      });
      const after = pictureOf(folder);
      expect(after["/seatd"]).toBe(`file 755: ${buildScript("2.0.0")}`);
      expect(after["/libseatd_screen.so"]).toBe("file 644: library B");
      expect(after["/seatd-holder"]).toBe("link -> seatd");
      expect(after["/.seatd-previous/seatd"]).toBe(before["/seatd"]);
      expect(after["/.seatd-previous/seatd-holder"]).toBe(before["/seatd-holder"]);
      expect(after["/.seatd-previous/.database-schema"]).toBe(`file 644: ${A_OPENS}\n`);
      expect(leftovers(folder)).toEqual([]);
    },
  );
});

describe("a swap cut off while placing names that may go neither way", () => {
  test.each([
    [
      "the database is past both builds",
      at(PAST_BOTH),
      "which neither seatd 1.0.0 nor seatd 2.0.0 is known to open",
    ],
    [
      "the database cannot be read",
      (): Promise<DatabaseState> => Promise.resolve({ kind: "unreadable", reason: "disk I/O error" }),
      "the database cannot be read (disk I/O error)",
    ],
  ])(
    "when %s is left as it is, its journal kept, and says where each build is",
    async (_case, database, why) => {
      const { folder, staging } = cutOff(2);
      const left = pictureOf(folder);

      const settled = await recoverSwap(folder, { database });

      if (settled.ok) {
        throw new Error("a swap that may go neither way was settled");
      }
      expect(settled.error.code).toBe("INSTALL_INTERRUPTED");
      expect(settled.error.reason).toContain(why);
      expect(settled.error.reason).toContain(`${staging}/kept`);
      expect(pictureOf(folder)).toEqual(left);
    },
  );
});

describe("a swap cut off while keeping the old build", () => {
  test("half way through moving the kept build is finished, whatever the database: the new build in place, the old one kept", async () => {
    const { folder, staging, swap, before } = preparedSwap();
    makeInstalled(`${folder}/.seatd-previous`, {
      executable: buildScript("0.9.0"),
      library: "library older",
    });
    moveJournal(swap, "placing");
    for (const entry of swap.journal.names) {
      placeName(swap, entry.name);
    }
    moveJournal(swap, "keeping");
    renameSync(`${folder}/.seatd-previous`, `${staging}/discarded-cut`);

    expect(await recoverSwap(folder, { database: at(PAST_BOTH) })).toEqual({
      ok: true,
      value: { kind: "finished", from: "1.0.0", to: "2.0.0" },
    });
    const after = pictureOf(folder);
    expect(after["/seatd"]).toBe(`file 755: ${buildScript("2.0.0")}`);
    expect(after["/.seatd-previous/seatd"]).toBe(before["/seatd"]);
    expect(after["/.seatd-previous/.database-schema"]).toBe(`file 644: ${A_OPENS}\n`);
    expect(leftovers(folder)).toEqual([]);
  });
});

describe("moving the journal on to keeping", () => {
  test("needs no new room: both journals are written before the first rename", () => {
    const { staging } = preparedSwap();

    expect(JSON.parse(readFileSync(`${staging}/journal-placing`, "utf8"))).toMatchObject({
      phase: "placing",
    });
    expect(JSON.parse(readFileSync(`${staging}/journal-keeping`, "utf8"))).toMatchObject({
      phase: "keeping",
      fromOpens: A_OPENS,
      toOpens: B_OPENS,
    });
  });

  test("failing puts the old build back while it opens the database, and says so", () => {
    const { folder, staging, swap, before } = preparedSwap();
    rmSync(`${staging}/journal-keeping`);

    expect(completeSwap(swap, { kind: "at", schema: A_OPENS })).toMatchObject({
      ok: false,
      error: { code: "INSTALL_FAILED", reason: expect.stringContaining("the build that was there is back") },
    });
    expect(pictureOf(folder)).toEqual(before);
    expect(leftovers(folder)).toEqual([]);
  });

  test("failing once the database is past the old build leaves the new one in place and says what the next run does, which it then does", async () => {
    const { folder, staging, swap } = preparedSwap();
    rmSync(`${staging}/journal-keeping`);

    const done = completeSwap(swap, { kind: "at", schema: B_OPENS });

    expect(done).toMatchObject({
      ok: false,
      error: {
        code: "INSTALL_INTERRUPTED",
        reason: expect.stringContaining(
          "the next seatd upgrade puts seatd 1.0.0 back while the database is at a schema it opens, and otherwise finishes placing seatd 2.0.0",
        ),
      },
    });
    expect(await recoverSwap(folder, { database: at(B_OPENS) })).toMatchObject({
      ok: true,
      value: { kind: "finished" },
    });
    expect(pictureOf(folder)["/seatd"]).toBe(`file 755: ${buildScript("2.0.0")}`);
    expect(leftovers(folder)).toEqual([]);
  });
});

describe("a swap whose placing fails", () => {
  test("puts back what it placed with renames alone, and the folder holds the old build", () => {
    const { folder, staging, swap, before } = preparedSwap();
    rmSync(`${staging}/next/seatd`);

    const done = completeSwap(swap, NO_DATABASE);

    expect(done).toMatchObject({ ok: false, error: { code: "INSTALL_FAILED" } });
    expect(pictureOf(folder)).toEqual(before);
    expect(leftovers(folder)).toEqual([]);
  });

  test("and whose putting back fails too keeps the old build whole, with the journal, until a later run puts it back", async () => {
    const { folder, staging, swap, before } = preparedSwap();
    // A folder where `seatd` was: renaming a file over it fails, both ways.
    rmSync(`${folder}/seatd`);
    mkdirSync(`${folder}/seatd/blocked`, { recursive: true });

    const done = completeSwap(swap, NO_DATABASE);

    expect(done).toMatchObject({ ok: false, error: { code: "INSTALL_INTERRUPTED" } });
    expect(readdirSync(folder)).toContain(JOURNAL_FILE);
    expect(pictureOf(`${staging}/kept`)).toMatchObject({
      "/seatd": before["/seatd"],
      "/libseatd_screen.so": before["/libseatd_screen.so"],
    });
    rmSync(`${folder}/seatd`, { recursive: true });

    expect(await recoverSwap(folder, { database: () => Promise.resolve(NO_DATABASE) })).toMatchObject({
      ok: true,
      value: { kind: "undone" },
    });
    expect(pictureOf(folder)).toEqual(before);
    expect(leftovers(folder)).toEqual([]);
  });
});
