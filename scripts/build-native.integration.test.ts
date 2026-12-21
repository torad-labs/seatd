import { expect, setDefaultTimeout, test } from "bun:test";
import { DEFAULT_LIBRARY_PATH } from "../packages/screen-engine/src/rio-screen-library.ts";
import { RUNNING_BUN_ENV, runToEnd, withTree } from "./_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const LOCK_MISMATCH = /lock file[^\n]*--locked/u;
const HOST_ENV: Record<string, string> = Object.fromEntries(
  Object.entries(RUNNING_BUN_ENV).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

const engine = "packages/screen-engine";
const script = "scripts/build-native.ts";

async function nativeScripts(): Promise<Record<string, string>> {
  const target = "scripts/build-native-target.ts";
  const lookup = `${engine}/src/rio-screen-library.ts`;
  const [buildScript, targetScript, libraryLookup] = await Promise.all([
    Bun.file(new URL(`../${script}`, import.meta.url)).text(),
    Bun.file(new URL(`../${target}`, import.meta.url)).text(),
    Bun.file(new URL(`../${lookup}`, import.meta.url)).text(),
  ]);
  return { [script]: buildScript, [target]: targetScript, [lookup]: libraryLookup };
}

test("the native build refuses an out-of-sync lockfile without rewriting it", async () => {
  const cargoLock = `${engine}/native/Cargo.lock`;
  const locked = 'version = 3\n\n[[package]]\nname = "lock-fixture"\nversion = "0.0.0"\n';
  const files = {
    ...(await nativeScripts()),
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

test("a worker's Cargo target directory cannot divert the library from the source loader", async () => {
  const crate = `${engine}/native`;
  const files = {
    ...(await nativeScripts()),
    [`${crate}/Cargo.toml`]: [
      "[package]",
      'name = "seatd_screen"',
      'version = "0.1.0"',
      'edition = "2021"',
      "[lib]",
      'crate-type = ["cdylib"]',
    ].join("\n"),
    [`${crate}/src/lib.rs`]: "pub const FIXTURE: u8 = 1;\n",
    [`${crate}/Cargo.lock`]: 'version = 3\n\n[[package]]\nname = "seatd_screen"\nversion = "0.1.0"\n',
  };
  await withTree(files, async (tree) => {
    const env = { ...HOST_ENV, ...Object.fromEntries([["CARGO_TARGET_DIR", `${tree}/elsewhere`]]) };
    const built = await runToEnd(["bun", script], { cwd: tree, env });
    expect(built.exit, built.stderr).toBe(0);
    const library = DEFAULT_LIBRARY_PATH.split("/").at(-1);
    expect(await Bun.file(`${tree}/${crate}/target/release/${library}`).exists()).toBe(true);
  });
});
