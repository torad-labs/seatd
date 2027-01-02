import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { inFolder, journalsIn, launch } from "./_seatless-launch.ts";

/** How many journals a folder its starter named keeps. */
const MOST_JOURNALS = 2000;
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const HOUR_MS = 3_600_000;
const AN_HOUR_AGO = new Date(Date.now() - HOUR_MS);

test("a folder its starter named keeps its last journals, and the oldest makes room however small they are", async () => {
  await inFolder(async (root) => {
    await launch(["/usr/bin/true"], { root }).exited;
    const [oldest = ""] = journalsIn(root);
    const pipes = `${root}/pipes`;
    const receipt = await Bun.file(`${pipes}/${oldest}/identity.json`).text();
    for (const name of readdirSync(`${pipes}/${oldest}`)) {
      utimesSync(`${pipes}/${oldest}/${name}`, AN_HOUR_AGO, AN_HOUR_AGO);
    }
    // With the next launch's own there is one too many.
    for (let count = 1; count < MOST_JOURNALS; count += 1) {
      const source = crypto.randomUUID();
      mkdirSync(`${pipes}/${source}`, { mode: PRIVATE_DIR });
      writeFileSync(`${pipes}/${source}/identity.json`, receipt.replaceAll(oldest, source), {
        mode: PRIVATE_FILE,
      });
    }
    const others = journalsIn(root).filter((name) => name !== oldest);
    // The first launch has answered for the folder already.
    rmSync(`${pipes}/sweep.json`, { force: true });
    expect(await launch(["/usr/bin/true"], { root }).exited).toBe(0);
    const left = new Set(journalsIn(root));
    expect(left.has(oldest)).toBe(false);
    expect(others.every((name) => left.has(name))).toBe(true);
    expect(left.size).toBe(MOST_JOURNALS);
  });
});
