import { expect, setDefaultTimeout, test } from "bun:test";
import { RUNNING_BUN_ENV, runToEnd, withTree } from "./_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const LOCK_MISMATCH = /lock file[^\n]*--locked/u;
const HOST_ENV: Record<string, string> = Object.fromEntries(
  Object.entries(RUNNING_BUN_ENV).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

test("the native build refuses an out-of-sync lockfile without rewriting it", async () => {
  const engine = "packages/screen-engine";
  const script = "scripts/build-native.ts";
  const target = "scripts/build-native-target.ts";
  const lookup = `${engine}/src/rio-screen-library.ts`;
  const [buildScript, targetScript, libraryLookup] = await Promise.all([
    Bun.file(new URL(`../${script}`, import.meta.url)).text(),
    Bun.file(new URL(`../${target}`, import.meta.url)).text(),
    Bun.file(new URL(`../${lookup}`, import.meta.url)).text(),
  ]);
  const cargoLock = `${engine}/native/Cargo.lock`;
  const locked = 'version = 3\n\n[[package]]\nname = "lock-fixture"\nversion = "0.0.0"\n';
  const files = {
    [script]: buildScript,
    [target]: targetScript,
    [lookup]: libraryLookup,
    [`${engine}/native/Cargo.toml`]:
      '[package]\nname = "lock-fixture"\nversion = "0.1.0"\nedition = "2021"\n',
    [`${engine}/native/src/lib.rs`]: "pub const FIXTURE: u8 = 1;\n",
    [cargoLock]: locked,
  };
  await withTree(files, async (tree) => {
    const built = await runToEnd(["bun", script], { cwd: tree, env: HOST_ENV });
    expect(built.exit).not.toBe(0);
    expect(built.stderr).toMatch(LOCK_MISMATCH);
    expect(await Bun.file(`${tree}/${cargoLock}`).text()).toBe(locked);
  });
});
