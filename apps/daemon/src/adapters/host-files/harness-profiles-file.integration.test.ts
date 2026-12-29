import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { absolute } from "#kernel/_seat-names.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { temporaryFolders } from "./_temp-folders.ts";
import { createHarnessProfilesFile } from "./harness-profiles-file.adapter.ts";

const NO_ACCESS_MODE = 0o000;
const OWNER_READ_WRITE_MODE = 0o600;
/** One byte past the most profiles text the daemon reads whole. */
const OVER_CAP_BYTES = 4_194_305;

const newFolder = temporaryFolders("/tmp/seatd-profiles-file-");

function profilesPathInNewFolder(): AbsolutePath {
  return absolute(`${newFolder()}/harness-profiles.json`);
}

describe("the harness profiles file", () => {
  test("a profile source sees creation and subsequent rewrites after an absent read", async () => {
    const path = profilesPathInNewFolder();
    const file = createHarnessProfilesFile(path);
    expect(await file.read()).toEqual({ kind: "absent" });
    writeFileSync(path, '[{"provider":"quill","executable":"quill"}]');

    expect(await file.read()).toEqual({ kind: "read", text: '[{"provider":"quill","executable":"quill"}]' });

    writeFileSync(path, "x".repeat(OVER_CAP_BYTES));
    expect(await file.read()).toEqual({
      kind: "unreadable",
      reason: `is larger than ${OVER_CAP_BYTES - 1} bytes`,
    });
    writeFileSync(path, "[]");
    expect(await file.read()).toEqual({ kind: "read", text: "[]" });
    expect(file.path).toBe(path);
  });
});

describe("the harness profiles file, unreadable", () => {
  test("a folder in the file's place is unreadable, and says so", async () => {
    const path = profilesPathInNewFolder();
    mkdirSync(path);

    const read = await createHarnessProfilesFile(path).read();

    expect(read.kind).toBe("unreadable");
    expect(read.kind === "unreadable" && read.reason.length > 0).toBe(true);
  });

  test("a file this user may not read is unreadable, with the system's reason", async () => {
    // Root reads any file, so the refusal shows only to an ordinary user.
    if (process.getuid?.() === 0) {
      return;
    }
    const path = profilesPathInNewFolder();
    writeFileSync(path, "[]");
    chmodSync(path, NO_ACCESS_MODE);
    try {
      const read = await createHarnessProfilesFile(path).read();

      expect(read.kind).toBe("unreadable");
      expect(read.kind === "unreadable" && read.reason.includes("EACCES")).toBe(true);
    } finally {
      chmodSync(path, OWNER_READ_WRITE_MODE);
    }
  });
});
