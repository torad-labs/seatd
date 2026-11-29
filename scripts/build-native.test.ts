import { expect, test } from "bun:test";
import { DEFAULT_LIBRARY_PATH } from "../packages/screen-engine/src/rio-screen-library.ts";
import { nativeBuildOf } from "./build-native-target.ts";

test("a native build leaves its library where source execution loads it", () => {
  expect(nativeBuildOf([])).toEqual({ path: DEFAULT_LIBRARY_PATH });
});

for (const arch of ["darwin-x86_64", "darwin-x64"]) {
  test(`${arch} selects the Intel Mac Cargo target and uses its own dylib, not the host's library`, () => {
    expect(nativeBuildOf(["--arch", arch])).toEqual({
      target: "x86_64-apple-darwin",
      path: Bun.fileURLToPath(
        new URL(
          "../packages/screen-engine/native/target/x86_64-apple-darwin/release/libseatd_screen.dylib",
          import.meta.url,
        ),
      ),
    });
  });
}

test("an unsupported or missing architecture does not silently select the host build", () => {
  expect(nativeBuildOf(["--arch", "linux-x86_64"])).toBeUndefined();
  expect(nativeBuildOf(["--arch"])).toBeUndefined();
});
