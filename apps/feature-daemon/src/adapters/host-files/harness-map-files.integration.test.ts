import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createHarnessMapFiles } from "./harness-map-files.adapter.ts";

/*
 * Splice's harness map on the host, as a pipe seat's plan looks at it: a look whose stamp moves whenever the file's
 * bytes may have, and a read of the whole text, neither of which throws.
 */

/** One byte past the most map text the daemon reads whole. */
const OVER_CAP_BYTES = 4_194_305;

const files = createHarnessMapFiles();
const folders: string[] = [];

// The tests of an integration file run at once (bunfig.toml, concurrentTestGlob), so the folders go when all are done.
afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function mapPathInNewFolder(): AbsolutePath {
  const folder = mkdtempSync("/tmp/seatd-harness-map-");
  folders.push(folder);
  const parsed = parseAbsolutePath(`${folder}/desktop-harnesses.json`);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${folder}`);
  }
  return parsed.value;
}

test("no file there is absent, to the look and to the read", () => {
  const path = mapPathInNewFolder();

  expect(files.look(path)).toEqual({ kind: "absent" });
  expect(files.read(path)).toEqual({ kind: "absent" });
});

test("a file there is read whole, and its look changes when the file is written again", async () => {
  const path = mapPathInNewFolder();
  await Bun.write(path, '{"version":1}');
  const first = files.look(path);

  expect(first).toMatchObject({ kind: "present" });
  expect(files.look(path)).toEqual(first);
  expect(files.read(path)).toEqual({ kind: "read", text: '{"version":1}' });

  await Bun.write(path, '{"version":1,"families":[]}');
  expect(files.look(path)).not.toEqual(first);
});

test("a file that opens with a byte-order mark reads with the mark kept, as the file holds it", async () => {
  const path = mapPathInNewFolder();
  await Bun.write(path, "\uFEFF{}");

  expect(files.read(path)).toEqual({ kind: "read", text: "\uFEFF{}" });
});

test("a file past the cap is unreadable to the read, with the reason", async () => {
  const path = mapPathInNewFolder();
  await Bun.write(path, "x".repeat(OVER_CAP_BYTES));

  expect(files.read(path)).toMatchObject({ kind: "unreadable" });
});

test("a folder in the file's place is unreadable, with the reason", async () => {
  const path = mapPathInNewFolder();
  // Bun.write makes the folders a file's path needs, so a file inside the map's path puts a folder in its place.
  await Bun.write(`${path}/inside`, "");

  expect(files.look(path)).toEqual({ kind: "unreadable", reason: "is not a file" });
  expect(files.read(path)).toMatchObject({ kind: "unreadable" });
});
