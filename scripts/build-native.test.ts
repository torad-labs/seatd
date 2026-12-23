import { expect, test } from "bun:test";
import { DEFAULT_LIBRARY_PATH } from "../packages/screen-engine/src/rio-screen-library.ts";
import { nativeBuildOf } from "./build-native-target.ts";

test("native builds use the loader's path; both Intel Mac spellings select the cross-built dylib", () => {
  const intel = {
    target: "x86_64-apple-darwin",
    path: Bun.fileURLToPath(
      new URL(
        "../packages/screen-engine/native/target/x86_64-apple-darwin/release/libseatd_screen.dylib",
        import.meta.url,
      ),
    ),
  } as const;
  expect(nativeBuildOf([])).toEqual({ path: DEFAULT_LIBRARY_PATH });
  expect(nativeBuildOf(["--arch", "darwin-x86_64"])).toEqual(intel);
  expect(nativeBuildOf(["--arch", "darwin-x64"])).toEqual(intel);
});

test("an unsupported or missing architecture does not silently select the host build", () => {
  expect(nativeBuildOf(["--arch", "linux-x86_64"])).toBeUndefined();
  expect(nativeBuildOf(["--arch"])).toBeUndefined();
});
