import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import type { DatabaseState } from "../../upgrade/database-guard.policy.ts";
import { buildScript, makeInstalled, pictureOf } from "./_install-tree.ts";
import { A_OPENS, at, B_OPENS, cleanUpSwaps, cutOff, NAMES, preparedSwap } from "./_prepared-swap.ts";
import { completeSwap } from "./build-swap.adapter.ts";
import { sweepStaging } from "./install-folder.adapter.ts";
import { recoverSwap } from "./swap-recovery.adapter.ts";
import { JOURNAL_FILE, moveJournal, placeName } from "./swap-steps.adapter.ts";

/*
 * A swap cut off at each of its steps, as a kill, a crash or a power cut leaves it: the folder must hold the old build
 * or the new one, whole, and the next run must settle it from the journal the way the database allows: back to the old
 * build while it opens the database, on to the new one once a daemon of the new build moved the database past the old,
 * and neither way, with nothing touched, when neither build is known to open it or it cannot be read. A swap whose
 * placing fails part way, and whose undoing fails too, keeps the old build whole until a later run can put it back.
 */

const PAST_BOTH = 9;
/** What a recovery says of a swap whose private folder, or the build it kept, is gone. */
const GONE_UNCHANGED = /is gone, .*; nothing was changed$/u;
const NO_DATABASE: DatabaseState = { kind: "absent" };

afterAll(cleanUpSwaps);

/** What a folder holds of the swap's own files, which must all be gone once it is settled. */
function leftovers(folder: string): readonly string[] {
  return readdirSync(folder).filter((name) => name.startsWith(".seatd-upgrade"));
}

describe("a swap cut off while placing names, over a database the old build opens", () => {
  test("every cut restores the original install and removes all staging", async () => {
    for (const [placed, next] of NAMES.entries()) {
      const { folder, before } = cutOff(placed);

      expect(await recoverSwap(folder, { database: at(A_OPENS) }), next).toEqual({
        ok: true,
        value: { kind: "undone", from: "1.0.0", to: "2.0.0" },
      });
      expect(pictureOf(folder), next).toEqual(before);
      expect(leftovers(folder), next).toEqual([]);
    }
  });

  test("after every name, before the journal moved on, is undone too, and so it is with no database yet", async () => {
    const { folder, before } = cutOff(NAMES.length);

    expect(await recoverSwap(folder, { database: () => Promise.resolve(NO_DATABASE) })).toMatchObject({
      ok: true,
      value: { kind: "undone" },
    });
    expect(pictureOf(folder)).toEqual(before);
  });

  test("before the first rename both phase journals are staged but no recovery is needed", async () => {
    const { folder, before, staging } = preparedSwap();
    expect(JSON.parse(readFileSync(`${staging}/journal-placing`, "utf8"))).toMatchObject({
      phase: "placing",
    });
    expect(JSON.parse(readFileSync(`${staging}/journal-keeping`, "utf8"))).toMatchObject({
      phase: "keeping",
      fromOpens: A_OPENS,
      toOpens: B_OPENS,
    });

    expect(await recoverSwap(folder, { database: at(A_OPENS) })).toEqual({ ok: true, value: undefined });
    sweepStaging(folder);
    expect(pictureOf(folder)).toEqual(before);
  });
});

describe("a swap cut off while placing names, once a daemon of the new build moved the database past the old", () => {
  test("every cut finishes the new build and keeps the old build and its schema", async () => {
    for (const [placed, next] of NAMES.entries()) {
      const { folder, before } = cutOff(placed);

      expect(await recoverSwap(folder, { database: at(B_OPENS) }), next).toEqual({
        ok: true,
        value: { kind: "finished", from: "1.0.0", to: "2.0.0" },
      });
      const after = pictureOf(folder);
      expect(after, next).toMatchObject({
        "/seatd": `file 755: ${buildScript("2.0.0")}`,
        "/libseatd_screen.so": "file 644: library B",
        "/seatd-holder": "link -> seatd",
        "/.seatd-previous/seatd": before["/seatd"],
        "/.seatd-previous/seatd-holder": before["/seatd-holder"],
        "/.seatd-previous/.database-schema": `file 644: ${A_OPENS}\n`,
      });
      expect(leftovers(folder), next).toEqual([]);
    }
  });
});

describe("a swap cut off while placing names that may go neither way", () => {
  test("recovery with no safe build reports why and preserves the journal and both builds", async () => {
    const { folder, staging } = cutOff(2);
    const left = pictureOf(folder);
    for (const [scenario, database, why] of [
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
    ] as const) {
      const settled = await recoverSwap(folder, { database });

      if (settled.ok) {
        throw new Error(`${scenario}: no safe recovery`);
      }
      expect(settled.error.code, scenario).toBe("INSTALL_INTERRUPTED");
      expect(settled.error.reason, scenario).toContain(why);
      expect(settled.error.reason, scenario).toContain(`${staging}/kept`);
      expect(pictureOf(folder), scenario).toEqual(left);
    }
  });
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
  test("a missing draft interrupts an undoable swap and still blocks recovery after migration", async () => {
    const { folder, staging, swap } = preparedSwap();
    rmSync(`${staging}/journal-keeping`);

    const done = await completeSwap(swap, () =>
      Promise.resolve({ state: { kind: "at", schema: A_OPENS }, path: "seatd.db" }),
    );

    expect(done).toMatchObject({
      ok: false,
      error: {
        code: "INSTALL_INTERRUPTED",
        reason: expect.stringContaining("journal-keeping"),
        hint: expect.stringContaining("by hand"),
      },
    });
    expect(readdirSync(folder)).toContain(JOURNAL_FILE);
    const left = pictureOf(folder);
    expect(await recoverSwap(folder, { database: at(B_OPENS) })).toMatchObject({
      ok: false,
      error: { code: "INSTALL_INTERRUPTED", reason: expect.stringContaining("journal-keeping") },
    });
    expect(pictureOf(folder)).toEqual(left);
  });
});

describe("a swap whose placing fails", () => {
  test("puts back what it placed with renames alone, and the folder holds the old build", async () => {
    const { folder, staging, swap, before } = preparedSwap();
    rmSync(`${staging}/next/seatd`);

    const done = await completeSwap(swap, () => Promise.resolve({ state: NO_DATABASE, path: "seatd.db" }));

    expect(done).toMatchObject({ ok: false, error: { code: "INSTALL_FAILED" } });
    expect(pictureOf(folder)).toEqual(before);
    expect(leftovers(folder)).toEqual([]);
  });

  test("and whose putting back fails too keeps the old build whole, with the journal, until a later run puts it back", async () => {
    const { folder, staging, swap, before } = preparedSwap();
    // A folder where `seatd` was: renaming a file over it fails, both ways.
    rmSync(`${folder}/seatd`);
    mkdirSync(`${folder}/seatd/blocked`, { recursive: true });

    const done = await completeSwap(swap, () => Promise.resolve({ state: NO_DATABASE, path: "seatd.db" }));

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

test("missing staging data leaves an interrupted install unchanged and says so", async () => {
  for (const [missing, part] of [
    ["its whole folder", ""],
    ["the old build it kept", "/kept"],
    ["the next build", "/next"],
    ["the draft for keeping", "/journal-keeping"],
  ] as const) {
    const { folder, staging } = cutOff(2);
    rmSync(`${staging}${part}`, { recursive: true });
    const left = pictureOf(folder);

    const settled = await recoverSwap(folder, { database: at(A_OPENS) });

    expect(settled, missing).toMatchObject({
      ok: false,
      error: {
        code: "INSTALL_INTERRUPTED",
        reason: expect.stringMatching(GONE_UNCHANGED),
      },
    });
    expect(pictureOf(folder), missing).toEqual(left);
  }
});
