import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { keepFirstOriginalSync } from "./first-original-file.adapter.ts";

/*
 * The first original of what seatd-pipe changes in another program's store is the one worth keeping: it reaches its
 * place whole, readable by its owner alone, and is never replaced by a later run's. Whatever is already at its place,
 * an empty file or a link included, is handed back as it is, never taken for a kept original.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;
const PERMISSION_BITS = 0o777;
const encoder = new TextEncoder();

async function withFolder(run: (dir: string) => Promise<void>): Promise<void> {
  const root = `/tmp/seatd-first-original-${crypto.randomUUID()}`;
  try {
    await run(`${root}/originals`);
  } finally {
    await Bun.$`rm -rf ${root}`.quiet();
  }
}

async function modeOf(path: string): Promise<number> {
  return (await Bun.file(path).stat()).mode % (PERMISSION_BITS + 1);
}

test("the first original is kept whole, for its owner alone", async () => {
  await withFolder(async (dir) => {
    const original = encoder.encode("as agy last wrote it");
    expect(keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", original)).toEqual({ kind: "saved" });
    expect(await Bun.file(`${dir}/conv.trajectory_metadata_blob`).bytes()).toEqual(original);
    expect(await modeOf(`${dir}/conv.trajectory_metadata_blob`)).toBe(OWNER_ONLY);
    expect(await modeOf(dir)).toBe(OWNER_DIR);
    // Nothing but the original is left in its folder.
    expect(readdirSync(dir)).toEqual(["conv.trajectory_metadata_blob"]);
  });
});

test("a later original never replaces the first", async () => {
  await withFolder(async (dir) => {
    const first = encoder.encode("first");
    keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", first);
    expect(keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", encoder.encode("later"))).toEqual({
      kind: "found",
      existing: first,
    });
    expect(await Bun.file(`${dir}/conv.trajectory_metadata_blob`).bytes()).toEqual(first);
  });
});

test("an empty file at the original's place is handed back as it is, not taken for a kept original", async () => {
  await withFolder(async (dir) => {
    mkdirSync(dir, { recursive: true });
    await Bun.write(`${dir}/conv.trajectory_metadata_blob`, "");
    expect(keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", encoder.encode("original"))).toEqual({
      kind: "found",
      existing: new Uint8Array(),
    });
    expect(await Bun.file(`${dir}/conv.trajectory_metadata_blob`).bytes()).toEqual(new Uint8Array());
  });
});

test("a link at the original's place, even a dangling one, is handed back with no bytes and not followed", async () => {
  await withFolder(async (dir) => {
    mkdirSync(dir, { recursive: true });
    symlinkSync(`${dir}/nowhere`, `${dir}/conv.trajectory_metadata_blob`);
    expect(keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", encoder.encode("original"))).toEqual({
      kind: "found",
      existing: undefined,
    });
    expect(await Bun.file(`${dir}/nowhere`).exists()).toBe(false);
  });
});

test("what an earlier save of the same original left half done goes when a save starts, and nothing else does", async () => {
  await withFolder(async (dir) => {
    mkdirSync(dir, { recursive: true });
    const stale = [
      `.conv.trajectory_metadata_blob.${crypto.randomUUID()}`,
      `.conv.trajectory_metadata_blob.${crypto.randomUUID()}.tmp`,
    ];
    const others = [
      `.other.trajectory_metadata_blob.${crypto.randomUUID()}`,
      `.other.trajectory_metadata_blob.${crypto.randomUUID()}.tmp`,
      ".conv.trajectory_metadata_blob.not-a-save",
      ".conv.trajectory_metadata_blob.not-a-save.tmp",
      "conv.trajectory_metadata_blob.notes",
    ];
    for (const name of [...stale, ...others]) {
      await Bun.write(`${dir}/${name}`, "part of a save");
    }
    const original = encoder.encode("original");
    expect(keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", original)).toEqual({ kind: "saved" });
    expect(readdirSync(dir).toSorted()).toEqual(["conv.trajectory_metadata_blob", ...others].toSorted());
    // A later save finds the original and takes it for nothing half done.
    await Bun.write(`${dir}/${stale[0]}`, "part of a later save");
    expect(keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", encoder.encode("later"))).toEqual({
      kind: "found",
      existing: original,
    });
    expect(readdirSync(dir).toSorted()).toEqual(["conv.trajectory_metadata_blob", ...others].toSorted());
  });
});

test("an original that cannot be kept throws, so the caller changes nothing", async () => {
  await withFolder(async (dir) => {
    await Bun.write(dir, "a file where the folder should be");
    expect(() => keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", encoder.encode("x"))).toThrow();
  });
});
