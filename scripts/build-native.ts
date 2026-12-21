// Builds the screen engine's Rust crate in release mode. Source runs load Cargo's native output;
// the executable build copies the selected library beside its binaries.
import { loadavg } from "node:os";
import { CRATE_DIR, nativeBuildOf } from "./build-native-target.ts";

const USAGE_EXIT = 64;
/** A host whose load over the last minute reaches this share of its CPUs is busy. */
const BUSY_SHARE = 0.75;
/** The compilers a build runs at once on a busy host: a share of it, so the runs around it keep moving. */
const BUSY_JOBS = 4;
const FLAG_SEPARATOR = "\u001f";
const WHITESPACE = /\s+/u;
const SOURCE_ROOT = Bun.fileURLToPath(new URL("../", import.meta.url));

/** Keep builder paths out of panic locations and debug data, including in dependencies. */
function remappedRustFlags(): string {
  const flags =
    Bun.env.CARGO_ENCODED_RUSTFLAGS?.split(FLAG_SEPARATOR) ??
    Bun.env.RUSTFLAGS?.trim().split(WHITESPACE) ??
    [];
  const { HOME: home, CARGO_HOME: cargo, RUSTUP_HOME: rustup } = Bun.env;
  const roots = [
    [SOURCE_ROOT, "/seatd/"],
    [cargo ?? home?.concat("/.cargo"), "/cargo"],
    [rustup ?? home?.concat("/.rustup"), "/rustup"],
  ] as const;
  for (const [path, neutral] of roots) {
    if (path !== undefined && path !== "") {
      flags.push(`--remap-path-prefix=${path}=${neutral}`);
    }
  }
  return flags.filter(Boolean).join(FLAG_SEPARATOR);
}

/**
 * How many compilers cargo runs at once, each holding its crate's memory: `CARGO_BUILD_JOBS` when it is set, as the
 * check machine sets it to its CPUs, else every CPU on a quiet host and a few on a busy one. A cold build compiles 63
 * crates in release; by default cargo starts one compiler for each CPU whatever the host is doing.
 */
function cargoJobs(): string {
  const asked = Bun.env.CARGO_BUILD_JOBS;
  if (asked !== undefined && asked !== "") {
    return asked;
  }
  const cpus = navigator.hardwareConcurrency;
  // The kernel's own figure on Linux and on macOS alike.
  const [lastMinute = 0] = loadavg();
  if (lastMinute >= cpus * BUSY_SHARE) {
    return String(Math.min(BUSY_JOBS, cpus));
  }
  return String(cpus);
}

const main = async (args: readonly string[]): Promise<number> => {
  const request = nativeBuildOf(args);
  if (request === undefined) {
    console.error("usage: bun scripts/build-native.ts [--arch darwin-x86_64 (or darwin-x64)]");
    return USAGE_EXIT;
  }
  const { path, target } = request;
  if (target !== undefined && process.platform !== "darwin") {
    console.error("build-native: darwin-x86_64 needs a macOS host with Apple's linker and SDK");
    return USAGE_EXIT;
  }

  let verb = "build";
  if (process.platform === "darwin") {
    verb = "rustc";
  }
  // Workers may export CARGO_TARGET_DIR. The source loader and packaging both read this crate's target.
  const command = ["cargo", verb, "--release", "--locked", "--jobs", cargoJobs(), "--target-dir", "target"];
  if (target !== undefined) {
    command.push("--target", target);
  }
  if (verb === "rustc") {
    // The Apple linker writes an absolute install name and object-file debug map independently
    // of rustc's remaps. Set the name and omit linker debug data on the final library only.
    command.push(
      "--lib",
      "--",
      "-Clink-arg=-Wl,-install_name,@loader_path/libseatd_screen.dylib",
      "-Clink-arg=-Wl,-S",
    );
  }
  const build = Bun.spawn(command, {
    cwd: CRATE_DIR,
    env: { ...Bun.env, ...Object.fromEntries([["CARGO_ENCODED_RUSTFLAGS", remappedRustFlags()]]) },
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await build.exited;
  if (exitCode !== 0) {
    console.error(`cargo build failed with exit code ${exitCode}`);
    return exitCode;
  }
  const library = Bun.file(path);
  if (!(await library.exists())) {
    console.error(`cargo build succeeded but ${path} does not exist`);
    return 1;
  }
  console.log(`built ${path} (${library.size} bytes)`);
  return 0;
};

process.exitCode = await main(Bun.argv.slice(2));
