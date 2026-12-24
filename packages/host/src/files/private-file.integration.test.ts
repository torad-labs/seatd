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
import { type PrivateWrite, replacePrivateFile, writePrivateFile } from "./private-file.ts";

/*
 * The one whole-file write, on a real folder: what a reader can find at the file's place is the old content or the
 * new, and for a new file nothing or all of it, even while it is written or after its writer dies part way; nothing at
 * the temporary name is opened or followed, and nothing of the write is left behind when it fails.
 * That the file and its folder reach the disk cannot be seen from a test; it is held by this being the one
 * implementation, and by ast-grep's one-atomic-replace refusing any other.
 */

const PERMISSION_BITS = 0o1000;
const OWNER_ONLY = 0o600;
const OWNER_RUNS = 0o700;
const READABLE = 0o644;
const UNIQUE = "known-unique";
/** A folder its owner may enter and write in, but not list or open, so it cannot be synced. */
const WRITE_ONLY_FOLDER = 0o300;
const OWNER_FOLDER = 0o700;
/** More than a file-size limit of one block lets through, so the write stops part way. */
const LARGER_THAN_THE_LIMIT = 65_536;
/** A new file large enough that writing it takes a reader many looks at its name. */
const LARGE = 67_108_864;
const CHILD = `${import.meta.dir}/_private-file-child.ts`;
/** A save's own temporary beside `ready`, as `writePrivateFile` names it from a random UUID. */
const READY_TEMPORARY = /^ready\.[0-9a-f-]{36}\.tmp$/u;
const encoder = new TextEncoder();
const OWN: PrivateWrite = { mode: OWNER_ONLY, unique: UNIQUE };
/** A watching process: told nothing, and saying on its error stream when it is looking. */
const WATCHING = { stdin: "ignore", stderr: "pipe" } as const;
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

/** What a watching process says on its error stream once it is looking: it is started before what it watches. */
async function watchingOf(watcher: { readonly stderr: ReadableStream<Uint8Array> }): Promise<string> {
  return new TextDecoder().decode((await watcher.stderr.getReader().read()).value);
}

describe("writePrivateFile", () => {
  test("makes a new file whole at the mode asked", () => {
    const dir = scratchFolder();

    const shim = writePrivateFile(`${dir}/shim`, encoder.encode("#!/bin/sh\n"), { ...OWN, mode: OWNER_RUNS });
    const hooks = writePrivateFile(`${dir}/hooks.json`, encoder.encode("{}"), OWN);
    const usage = writePrivateFile(`${dir}/usage.json`, encoder.encode("1"), { ...OWN, isSynced: false });

    const confirmed = { ok: true, value: { folderSync: "confirmed" } } as const;
    expect([shim, hooks]).toEqual([confirmed, confirmed]);
    expect(usage).toEqual({ ok: true, value: { folderSync: "unasked" } });
    expect(readFileSync(`${dir}/usage.json`, "utf8")).toBe("1");
    expect(readFileSync(`${dir}/shim`, "utf8")).toBe("#!/bin/sh\n");
    expect(modeOf(`${dir}/shim`)).toBe(OWNER_RUNS);
    expect(modeOf(`${dir}/hooks.json`)).toBe(OWNER_ONLY);
    expect(readdirSync(dir).sort()).toEqual(["hooks.json", "shim", "usage.json"]);
  });

  test("never opens what is already there: a file is left as it was, and a link is not followed", () => {
    const dir = scratchFolder();
    writeFileSync(`${dir}/taken`, "someone else's");
    writeFileSync(`${dir}/decoy`, "untouched");
    symlinkSync(`${dir}/decoy`, `${dir}/linked`);

    const onFile = writePrivateFile(`${dir}/taken`, encoder.encode("mine"), OWN);
    const onLink = writePrivateFile(`${dir}/linked`, encoder.encode("mine"), OWN);

    const taken = { ok: false, error: { step: "write", cause: { code: "EEXIST" }, leftover: undefined } };
    expect([onFile, onLink]).toMatchObject([taken, taken]);
    expect(readFileSync(`${dir}/taken`, "utf8")).toBe("someone else's");
    expect(readFileSync(`${dir}/decoy`, "utf8")).toBe("untouched");
    expect(readdirSync(dir).sort()).toEqual(["decoy", "linked", "taken"]);
  });

  test("a reader looking at a new file's name while it is written finds nothing there, then all of it", async () => {
    const dir = scratchFolder();
    const path = `${dir}/large`;
    const watcher = Bun.spawn([process.execPath, CHILD, path, `${LARGE}`, "watch"], WATCHING);
    expect(await watchingOf(watcher)).toBe("watching\n");

    const written = writePrivateFile(path, new Uint8Array(LARGE).fill(1), OWN);
    if (!written.ok) {
      watcher.kill();
    }
    const [sizes] = await Promise.all([new Response(watcher.stdout).text(), watcher.exited]);

    expect(written.ok).toBe(true);
    expect(JSON.parse(sizes)).toEqual([LARGE]);
  });
});

describe("replacePrivateFile", () => {
  test("replaces the file whole at the mode asked, and leaves only the file", () => {
    const dir = scratchFolder();
    const path = `${dir}/host.token`;
    writeFileSync(path, "old", { mode: READABLE });
    chmodSync(path, READABLE);

    expect(replacePrivateFile(path, encoder.encode("new"), { mode: OWNER_ONLY, unique: UNIQUE })).toEqual({
      ok: true,
      value: { folderSync: "confirmed" },
    });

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

describe("written, with the folder's sync not confirmed", () => {
  test("a folder that cannot be synced still gets the new file, and says why the sync is not confirmed", () => {
    const dir = scratchFolder();
    const path = `${dir}/holder.token`;
    writeFileSync(path, "old");
    chmodSync(dir, WRITE_ONLY_FOLDER);

    const replaced = replacePrivateFile(path, encoder.encode("new"), { mode: OWNER_ONLY, unique: UNIQUE });
    const written = writePrivateFile(`${dir}/hooks.json`, encoder.encode("{}"), OWN);
    const contents = readFileSync(path, "utf8");
    chmodSync(dir, OWNER_FOLDER);

    expect(replaced).toMatchObject({
      ok: true,
      value: { folderSync: "unconfirmed", cause: { code: "EACCES" } },
    });
    expect(written).toMatchObject({
      ok: true,
      value: { folderSync: "unconfirmed", cause: { code: "EACCES" } },
    });
    expect(contents).toBe("new");
    expect(readdirSync(dir).sort()).toEqual(["holder.token", "hooks.json"]);
  });
});

describe("a write that fails part way", () => {
  test("leaves the old content and no temporary", async () => {
    const dir = scratchFolder();
    const path = `${dir}/ready`;
    writeFileSync(path, "old");
    // A file-size limit of one block, its signal ignored, makes the write past it fail with EFBIG, as a full disk.
    const child = Bun.spawn(
      [
        "sh",
        "-c",
        'trap "" XFSZ; ulimit -f 1; exec "$0" "$@"',
        process.execPath,
        CHILD,
        path,
        `${LARGER_THAN_THE_LIMIT}`,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
    );
    const [said] = await Promise.all([new Response(child.stdout).text(), child.exited]);

    expect(JSON.parse(said)).toEqual({ isReplaced: false, step: "write", code: "EFBIG", leftover: null });
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["ready"]);
  });

  test("a writer cut part way leaves nothing at a new file's name, never part of it, and the next write makes it", async () => {
    const dir = scratchFolder();
    const cutter = Bun.spawn([process.execPath, CHILD, `${dir}/ready`, `${LARGE}`, "cut"], WATCHING);
    const [said] = await Promise.all([new Response(cutter.stdout).text(), cutter.exited]);
    const { atNames, last }: { atNames: string[]; last: { dir: string; isPartWay: boolean } } =
      JSON.parse(said);
    const path = `${last.dir}/ready`;

    expect(atNames.filter((found) => found !== "nothing" && found !== "whole")).toEqual([]);
    expect([last.isPartWay, atNames.at(-1)]).toEqual([true, "nothing"]);
    expect(readdirSync(last.dir)).toEqual([expect.stringMatching(READY_TEMPORARY)]);
    expect(writePrivateFile(path, encoder.encode("whole"), OWN).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("whole");
  });
});
