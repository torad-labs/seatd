import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { replacePrivateFile, writePrivateFile } from "./private-file.ts";

/*
 * The one whole-file write, on a real folder: what a reader can find at the file's place is the old content or the
 * new, nothing at the temporary name is opened or followed, and nothing of the write is left behind when it fails.
 * That the file and its folder reach the disk cannot be seen from a test; it is held by this being the one
 * implementation, and by ast-grep's one-atomic-replace refusing any other.
 */

const PERMISSION_BITS = 0o1000;
const OWNER_ONLY = 0o600;
const OWNER_RUNS = 0o700;
const READABLE = 0o644;
const UNIQUE = "known-unique";
const encoder = new TextEncoder();
const folders: string[] = [];

afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function scratchFolder(): string {
  const made = realpathSync(mkdtempSync("/tmp/seatd-private-file-"));
  folders.push(made);
  return made;
}

function modeOf(path: string): number {
  return lstatSync(path).mode % PERMISSION_BITS;
}

describe("writePrivateFile", () => {
  test("makes a new file whole at the mode asked", () => {
    const dir = scratchFolder();

    expect(writePrivateFile(`${dir}/shim`, encoder.encode("#!/bin/sh\n"), { mode: OWNER_RUNS }).ok).toBe(
      true,
    );
    expect(writePrivateFile(`${dir}/hooks.json`, encoder.encode("{}"), { mode: OWNER_ONLY }).ok).toBe(true);

    expect(readFileSync(`${dir}/shim`, "utf8")).toBe("#!/bin/sh\n");
    expect(modeOf(`${dir}/shim`)).toBe(OWNER_RUNS);
    expect(modeOf(`${dir}/hooks.json`)).toBe(OWNER_ONLY);
  });

  test("never opens what is already there: a file is left as it was, and a link is not followed", () => {
    const dir = scratchFolder();
    writeFileSync(`${dir}/taken`, "someone else's");
    writeFileSync(`${dir}/decoy`, "untouched");
    symlinkSync(`${dir}/decoy`, `${dir}/linked`);

    const onFile = writePrivateFile(`${dir}/taken`, encoder.encode("mine"), { mode: OWNER_ONLY });
    const onLink = writePrivateFile(`${dir}/linked`, encoder.encode("mine"), { mode: OWNER_ONLY });

    expect(onFile).toMatchObject({ ok: false, error: { step: "write", leftover: undefined } });
    expect(onLink).toMatchObject({ ok: false, error: { step: "write", leftover: undefined } });
    expect(readFileSync(`${dir}/taken`, "utf8")).toBe("someone else's");
    expect(readFileSync(`${dir}/decoy`, "utf8")).toBe("untouched");
  });
});

describe("replacePrivateFile", () => {
  test("replaces the file whole at the mode asked, and leaves only the file", () => {
    const dir = scratchFolder();
    const path = `${dir}/host.token`;
    writeFileSync(path, "old", { mode: READABLE });
    chmodSync(path, READABLE);

    expect(replacePrivateFile(path, encoder.encode("new"), { mode: OWNER_ONLY, unique: UNIQUE }).ok).toBe(
      true,
    );

    expect(readFileSync(path, "utf8")).toBe("new");
    expect(modeOf(path)).toBe(OWNER_ONLY);
    expect(readdirSync(dir)).toEqual(["host.token"]);
  });

  test("replaces a link at the file's place and never writes through it", () => {
    const dir = scratchFolder();
    const path = `${dir}/mcp_config.json`;
    writeFileSync(`${dir}/decoy`, "untouched");
    symlinkSync(`${dir}/decoy`, path);

    expect(replacePrivateFile(path, encoder.encode("{}"), { mode: OWNER_ONLY, unique: UNIQUE }).ok).toBe(
      true,
    );

    expect(lstatSync(path).isFile()).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("{}");
    expect(readFileSync(`${dir}/decoy`, "utf8")).toBe("untouched");
  });

  test("a link or a file at the temporary name is neither followed nor removed, and the old file stands", () => {
    const dir = scratchFolder();
    const path = `${dir}/ready`;
    writeFileSync(path, "old");
    writeFileSync(`${dir}/decoy`, "untouched");
    symlinkSync(`${dir}/decoy`, `${path}.${UNIQUE}.tmp`);

    const replaced = replacePrivateFile(path, encoder.encode("new"), { mode: OWNER_ONLY, unique: UNIQUE });

    expect(replaced).toMatchObject({ ok: false, error: { step: "write", leftover: undefined } });
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readFileSync(`${dir}/decoy`, "utf8")).toBe("untouched");
    expect(readlinkSync(`${path}.${UNIQUE}.tmp`)).toBe(`${dir}/decoy`);
  });
});

describe("replacePrivateFile, when it does not replace", () => {
  test("a hidden temporary is named with a dot, beside the file", () => {
    const dir = scratchFolder();
    mkdirSync(`${dir}/calls`);
    writeFileSync(`${dir}/calls/.c.a.${UNIQUE}.tmp`, "taken");

    const hidden = { mode: OWNER_ONLY, unique: UNIQUE, isHidden: true };
    expect(replacePrivateFile(`${dir}/calls/c.a`, encoder.encode("x"), hidden)).toMatchObject({
      ok: false,
      error: { step: "write" },
    });
    expect(readdirSync(`${dir}/calls`)).toEqual([`.c.a.${UNIQUE}.tmp`]);
  });

  test("when the rename fails the old place is as it was and no temporary is left", () => {
    const dir = scratchFolder();
    mkdirSync(`${dir}/target`);

    const replaced = replacePrivateFile(`${dir}/target`, encoder.encode("x"), {
      mode: OWNER_ONLY,
      unique: UNIQUE,
    });

    expect(replaced).toMatchObject({ ok: false, error: { step: "rename", leftover: undefined } });
    expect(lstatSync(`${dir}/target`).isDirectory()).toBe(true);
    expect(readdirSync(dir)).toEqual(["target"]);
  });
});

describe("replacePrivateFile, when the caller or the name says no", () => {
  test("a target the caller sees changed is left as it is, and so is a target whose check throws", () => {
    const dir = scratchFolder();
    const path = `${dir}/transcript.jsonl`;
    writeFileSync(path, "grown meanwhile\n");
    const failure = new Error("could not read the target");

    const changed = replacePrivateFile(path, encoder.encode("mended\n"), {
      mode: OWNER_ONLY,
      unique: UNIQUE,
      isUnchanged: (): boolean => false,
    });
    const threw = replacePrivateFile(path, encoder.encode("mended\n"), {
      mode: OWNER_ONLY,
      unique: UNIQUE,
      isUnchanged: (): boolean => {
        throw failure;
      },
    });

    expect(changed).toEqual({ ok: false, error: { step: "check", cause: undefined, leftover: undefined } });
    expect(threw).toEqual({ ok: false, error: { step: "check", cause: failure, leftover: undefined } });
    expect(readFileSync(path, "utf8")).toBe("grown meanwhile\n");
    expect(readdirSync(dir)).toEqual(["transcript.jsonl"]);
  });

  test("a temporary name that would leave the file's folder is refused", () => {
    const dir = scratchFolder();
    mkdirSync(`${dir}/elsewhere`);

    const replaced = replacePrivateFile(`${dir}/file`, encoder.encode("x"), {
      mode: OWNER_ONLY,
      unique: "/../elsewhere/x",
    });

    expect(replaced).toMatchObject({ ok: false, error: { step: "write" } });
    expect(readdirSync(dir)).toEqual(["elsewhere"]);
    expect(readdirSync(`${dir}/elsewhere`)).toEqual([]);
  });
});
