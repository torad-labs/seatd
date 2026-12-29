import { expect, test } from "bun:test";
import { absolute } from "#kernel/_seat-names.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { temporaryFolders } from "./_temp-folders.ts";
import { createHarnessMapFiles } from "./harness-map-files.adapter.ts";

/*
 * Splice's harness map on the host, as a pipe seat's plan looks at it: a look whose stamp moves whenever the file's
 * bytes may have, and a read of the whole text, neither of which throws.
 */

/** One byte past the most map text the daemon reads whole. */
const OVER_CAP_BYTES = 4_194_305;

const files = createHarnessMapFiles();
const newFolder = temporaryFolders("/tmp/seatd-harness-map-");

function mapPathInNewFolder(): AbsolutePath {
  return absolute(`${newFolder()}/desktop-harnesses.json`);
}

test("the stamp and exact bytes follow the map from absent through creation and a BOM rewrite", async () => {
  const path = mapPathInNewFolder();

  expect(files.look(path)).toEqual({ kind: "absent" });
  expect(files.read(path)).toEqual({ kind: "absent" });

  await Bun.write(path, '{"version":1}');
  const first = files.look(path);

  expect(first).toMatchObject({ kind: "present" });
  expect(files.look(path)).toEqual(first);
  expect(files.read(path)).toEqual({ kind: "read", text: '{"version":1}' });

  const rewritten = "\uFEFF{}";
  await Bun.write(path, rewritten);
  expect(files.look(path)).not.toEqual(first);
  expect(files.read(path)).toEqual({ kind: "read", text: rewritten });

  await Bun.write(path, "x".repeat(OVER_CAP_BYTES));
  expect(files.look(path)).toMatchObject({ kind: "present" });
  expect(files.read(path)).toEqual({
    kind: "unreadable",
    reason: `is larger than ${OVER_CAP_BYTES - 1} bytes`,
  });
});

test("a folder in the file's place is unreadable, with the reason", async () => {
  const path = mapPathInNewFolder();
  // Bun.write makes the folders a file's path needs, so a file inside the map's path puts a folder in its place.
  await Bun.write(`${path}/inside`, "");

  expect(files.look(path)).toEqual({ kind: "unreadable", reason: "is not a file" });
  expect(files.read(path)).toMatchObject({ kind: "unreadable" });
});
