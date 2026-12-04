import { expect, test } from "bun:test";
import { keepFirstOriginalSync } from "./first-original-file.adapter.ts";

/*
 * The first original of what seatd-pipe changes in another program's store is the one worth keeping: it is written
 * whole, readable by its owner alone, and never replaced by a later run's.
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
    expect(keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", original)).toBe("saved");
    expect(await Bun.file(`${dir}/conv.trajectory_metadata_blob`).bytes()).toEqual(original);
    expect(await modeOf(`${dir}/conv.trajectory_metadata_blob`)).toBe(OWNER_ONLY);
    expect(await modeOf(dir)).toBe(OWNER_DIR);
  });
});

test("a later original never replaces the first", async () => {
  await withFolder(async (dir) => {
    const first = encoder.encode("first");
    keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", first);
    expect(keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", encoder.encode("later"))).toBe(
      "already-kept",
    );
    expect(await Bun.file(`${dir}/conv.trajectory_metadata_blob`).bytes()).toEqual(first);
  });
});

test("an original that cannot be kept throws, so the caller changes nothing", async () => {
  await withFolder(async (dir) => {
    await Bun.write(dir, "a file where the folder should be");
    expect(() => keepFirstOriginalSync(dir, "conv.trajectory_metadata_blob", encoder.encode("x"))).toThrow();
  });
});
