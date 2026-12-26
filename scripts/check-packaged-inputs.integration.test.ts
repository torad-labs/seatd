import { expect, test } from "bun:test";
import { runToEnd, withTree } from "./_temp-tree.ts";

const SCRIPT = Bun.fileURLToPath(new URL("./check-packaged-inputs.sh", import.meta.url));
const SOURCE = "12345678";
const SLIM = "dist/rig-archive/seatd-pipe-1234567-darwin-x86_64.tar.gz";
const FULL = "dist/rig-archive/seatd-1234567-darwin-x86_64.tar.gz";
const PAIR = { [SLIM]: "slim bytes", [FULL]: "full bytes" };

function verify(files: Record<string, string>, commit = SOURCE): ReturnType<typeof runToEnd> {
  const slim = Bun.SHA256.hash(PAIR[SLIM], "hex");
  const full = Bun.SHA256.hash(PAIR[FULL], "hex");
  return withTree(files, (cwd) => runToEnd(["bash", SCRIPT, commit, slim, full], { cwd }));
}

test("both Intel runners require the exact pair produced by their build", async () => {
  const result = await verify(PAIR);
  expect(result.exit, result.stderr).toBe(0);
});

test("a missing, crossed or changed archive invalidates the pair before extraction", async () => {
  const results = await Promise.all([
    verify({ [SLIM]: PAIR[SLIM] }),
    verify({ [FULL]: PAIR[FULL] }),
    verify({ [SLIM]: PAIR[FULL], [FULL]: PAIR[SLIM] }),
    verify({ ...PAIR, [FULL]: "changed" }),
    verify({ ...PAIR, [SLIM]: "changed" }),
    verify(PAIR, "abcdef01"),
  ]);
  for (const result of results) {
    expect(result.exit).not.toBe(0);
  }
});
