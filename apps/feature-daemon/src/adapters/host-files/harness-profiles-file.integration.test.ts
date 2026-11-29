import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createHarnessProfilesFile } from "./harness-profiles-file.adapter.ts";

const NO_ACCESS_MODE = 0o000;
const OWNER_READ_WRITE_MODE = 0o600;
/** One byte past the most profiles text the daemon reads whole. */
const OVER_CAP_BYTES = 4_194_305;

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${raw}`);
  }
  return parsed.value;
}

const folders: string[] = [];

// The tests of an integration file run at once (bunfig.toml, concurrentTestGlob), so the folders go when all
// of them are done: removed after each, one test's would go while another still reads its file.
afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function profilesPathInNewFolder(): AbsolutePath {
  const folder = mkdtempSync("/tmp/seatd-profiles-file-");
  folders.push(folder);
  return absolute(`${folder}/harness-profiles.json`);
}

describe("the harness profiles file", () => {
  test("no file there reads as absent", async () => {
    const path = profilesPathInNewFolder();

    expect(await createHarnessProfilesFile(path).read()).toEqual({ kind: "absent" });
  });

  test("a file there reads as its whole text, again after it changes", async () => {
    const path = profilesPathInNewFolder();
    const file = createHarnessProfilesFile(path);
    writeFileSync(path, '[{"provider":"quill","executable":"quill"}]');

    expect(await file.read()).toEqual({ kind: "read", text: '[{"provider":"quill","executable":"quill"}]' });

    writeFileSync(path, "[]");
    expect(await file.read()).toEqual({ kind: "read", text: "[]" });
    expect(file.path).toBe(path);
  });
});

describe("the harness profiles file, unreadable", () => {
  test("a file past the cap is unreadable, and says so", async () => {
    const path = profilesPathInNewFolder();
    writeFileSync(path, "x".repeat(OVER_CAP_BYTES));

    const read = await createHarnessProfilesFile(path).read();

    expect(read.kind).toBe("unreadable");
    expect(read.kind === "unreadable" && read.reason.length > 0).toBe(true);
  });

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
