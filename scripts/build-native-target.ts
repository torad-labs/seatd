import { DEFAULT_LIBRARY_PATH } from "../packages/screen-engine/src/rio-screen-library.ts";

const CRATE_DIR = Bun.fileURLToPath(new URL("../packages/screen-engine/native/", import.meta.url));
const INTEL_MAC_ARCH = "darwin-x86_64";
const INTEL_MAC_RUST_TARGET = "x86_64-apple-darwin";
const INTEL_MAC_LIBRARY_PATH = `${CRATE_DIR}target/${INTEL_MAC_RUST_TARGET}/release/libseatd_screen.dylib`;

interface NativeBuild {
  readonly target?: typeof INTEL_MAC_RUST_TARGET;
  readonly path: string;
}

function nativeBuildOf(args: readonly string[]): NativeBuild | undefined {
  if (args.length === 0) {
    return { path: DEFAULT_LIBRARY_PATH };
  }
  const [option, arch] = args;
  if (args.length === 2 && option === "--arch" && (arch === INTEL_MAC_ARCH || arch === "darwin-x64")) {
    return { target: INTEL_MAC_RUST_TARGET, path: INTEL_MAC_LIBRARY_PATH };
  }
  return undefined;
}

export { CRATE_DIR, INTEL_MAC_ARCH, INTEL_MAC_LIBRARY_PATH, nativeBuildOf };
