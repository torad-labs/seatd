// The single-file build: compiles the daemon, the terminal holder and the CLIs with `bun build --compile` into one
// folder, dist/ unless `--out <folder>` names another, and puts the screen engine's library beside them, which is
// where a compiled daemon looks for it (rio-screen-library.ts), with the host's service files from packaging/. Program
// names after the options build those alone. With --archive only this build's artifacts are packed.
// The library is built first when missing or stale. Everything is compiled into a staging folder, then renamed into
// place, so a daemon running from the output folder keeps the files it has open: a rename gives the folder a new
// file and leaves the running one alone, where a write would cut the library out from under it.
// See CONTRIBUTING.md.
import cliManifest from "../apps/cli/package.json" with { type: "json" };
import pipeManifest from "../apps/pipe/package.json" with { type: "json" };
import workflowsManifest from "../apps/programs/package.json" with { type: "json" };
import webManifest from "../apps/web/package.json" with { type: "json" };
import { SEATD_BUILD_DEFINE } from "../packages/protocol/src/seatd-variables.ts";
import { DEFAULT_LIBRARY_PATH, LIBRARY_FILE_NAME } from "../packages/screen-engine/src/rio-screen-library.ts";
import { buildArchive } from "./build-archive.ts";
import { buildIdentityDefines } from "./build-identity.ts";
import { INTEL_MAC_ARCH, INTEL_MAC_LIBRARY_PATH } from "./build-native-target.ts";
import { type BuildRequest, buildRequestOf, type Executable, INTEL_MAC_BUN_TARGET } from "./build-request.ts";
import { isOnPinnedBun, RUNNING_BUN, UNPINNED_EXIT } from "./bun-pin.ts";

const WEB_APP_DIR = Bun.fileURLToPath(new URL("../apps/web/", import.meta.url));

// A file URL is percent-encoded, so a path is read from it with fileURLToPath, never from its pathname.
const ROOT = Bun.fileURLToPath(new URL("..", import.meta.url));
const NATIVE_DIR = `${ROOT}packages/screen-engine/native/`;
const DEFAULT_OUT = `${ROOT}dist`;

/** The daemon has no bin of its own: it is started by the unit, not found on a PATH. */
const DAEMON_NAME = "seatd-daemon";
const DAEMON_ENTRY = "apps/daemon/src/main.ts";
/** The terminal holder is started by its own unit, seatd-holder.service, and has no bin either. */
const HOLDER_NAME = "seatd-holder";
const HOLDER_ENTRY = "apps/holder/src/main.ts";
const NO_SCREEN_LIBRARY = new Set(["seatd-pipe", "seatd-workflows"]);
const MULTICALL_NAME = "seatd";
const MULTICALL_ENTRY = "scripts/seatd-multicall.ts";
const MULTICALL_DEFINE: string = `${SEATD_BUILD_DEFINE.multicall}=true`;

/**
 * The service files a host installs beside the programs, its own platform's: systemd's user units on Linux, launchd's
 * agents on a Mac. They go into the output folder with the programs, so a release's folder holds everything its
 * install lines copy and a host with no source tree installs from it alone (docs/getting-started.md, Install
 * the programs).
 */
const serviceFilesOf = (platform: string): { readonly folder: string; readonly pattern: string } => {
  if (platform === "darwin") {
    return { folder: `${ROOT}packaging/launchd/`, pattern: "*.plist" };
  }
  return { folder: `${ROOT}packaging/systemd/`, pattern: "*.service" };
};
const SERVICE_FILES = serviceFilesOf(process.platform);

// Everything the Rust crate is built from. Cargo's own output in target/ is not among them.
const NATIVE_SOURCES = ["src/**/*", "vendor/**/*", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml"];

// A compiled executable reads a `.env` and a `bunfig.toml` from its working directory unless told not to. The
// daemon's working directory is the folder its seats start in, and the CLIs run wherever their user is, so a file
// there must never become configuration: the environment the unit or the shell gives is all they read.
// The sourcemap is embedded, so a crash names the source file and line instead of the minified bundle.
const COMPILE_FLAGS = [
  "--compile",
  "--sourcemap=inline",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];

const USAGE =
  "usage: bun scripts/build.ts [--out <absolute folder>] [--archive <name> [--pipe-archive <name>]] [--target=bun-darwin-x64] [<program>...]";
const LEADING_DOT_SLASH = /^\.\//u;

const manifestBins = (dir: string, bin: Readonly<Record<string, string>>): Executable[] =>
  Object.entries(bin).map(([name, entry]) => ({
    name,
    entry: `${dir}${entry.replace(LEADING_DOT_SLASH, "")}`,
  }));

const executables = (): readonly Executable[] => [
  { name: DAEMON_NAME, entry: DAEMON_ENTRY },
  { name: HOLDER_NAME, entry: HOLDER_ENTRY },
  ...manifestBins("apps/cli/", cliManifest.bin),
  ...manifestBins("apps/pipe/", pipeManifest.bin),
  ...manifestBins(WEB_APP_DIR, webManifest.bin),
  ...manifestBins("apps/programs/", workflowsManifest.bin),
];

const newestSourceTimeOf = async (pattern: string): Promise<number> => {
  let newest = 0;
  for await (const path of new Bun.Glob(pattern).scan({ cwd: NATIVE_DIR, onlyFiles: true })) {
    newest = Math.max(newest, Bun.file(`${NATIVE_DIR}${path}`).lastModified);
  }
  return newest;
};

const newestSourceTime = async (): Promise<number> =>
  Math.max(
    Bun.file(`${ROOT}scripts/build-native.ts`).lastModified,
    ...(await Promise.all(NATIVE_SOURCES.map(newestSourceTimeOf))),
  );

const isLibraryCurrent = async (path: string): Promise<boolean> => {
  const library = Bun.file(path);
  if (!(await library.exists())) {
    return false;
  }
  return library.lastModified >= (await newestSourceTime());
};

const buildLibraryIfStale = async (path: string, target: BuildRequest["target"]): Promise<boolean> => {
  if (await isLibraryCurrent(path)) {
    console.log(`the screen engine library is current: ${path}`);
    return true;
  }
  const command = [RUNNING_BUN, "scripts/build-native.ts"];
  if (target === INTEL_MAC_BUN_TARGET) {
    command.push("--arch", INTEL_MAC_ARCH);
  }
  const native = Bun.spawn(command, { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
  return (await native.exited) === 0;
};

/** Compiles one executable. A failure prints what the compiler said, which is nothing on success. */
const compile = async (
  executable: Executable,
  { stage, target, defines }: { stage: string; target: BuildRequest["target"]; defines: readonly string[] },
): Promise<boolean> => {
  const outfile = `${stage}/${executable.name}`;
  const command = [RUNNING_BUN, "build", ...COMPILE_FLAGS, ...defines, executable.entry];
  command.push("--outfile", outfile);
  if (target !== undefined) {
    command.push(`--target=${target}`);
  }
  const compiler = Bun.spawn(command, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const [report, complaint, exitCode] = await Promise.all([
    new Response(compiler.stdout).text(),
    new Response(compiler.stderr).text(),
    compiler.exited,
  ]);
  if (exitCode !== 0) {
    console.error(`compiling ${executable.name} from ${executable.entry} failed with exit code ${exitCode}`);
    console.error(`${report}${complaint}`.trim());
    return false;
  }
  return true;
};

/**
 * `mv -f` renames within one filesystem, which the staging folder inside the output folder guarantees. The folder goes
 * last, as POSIX has it: GNU's `-t`, which puts it first, is not in the `mv` macOS ships.
 */
const moveInto = async (folder: string, paths: readonly string[]): Promise<boolean> => {
  const move = Bun.spawn(["mv", "-f", ...paths, folder], { stdout: "inherit", stderr: "inherit" });
  return (await move.exited) === 0;
};

const removeFolder = async (folder: string): Promise<void> => {
  await Bun.spawn(["rm", "-rf", folder]).exited;
};

const serviceFileNames = async (): Promise<readonly string[]> => {
  const names: string[] = [];
  for await (const name of new Bun.Glob(SERVICE_FILES.pattern).scan({
    cwd: SERVICE_FILES.folder,
    onlyFiles: true,
  })) {
    names.push(name);
  }
  return names.sort((a, b) => a.localeCompare(b));
};

const stageLibrary = async (
  stage: string,
  { built, target }: BuildRequest,
): Promise<string[] | undefined> => {
  // Neither the standalone pipe nor the coordinator opens the screen engine.
  if (built.every(({ name }) => NO_SCREEN_LIBRARY.has(name))) {
    return [];
  }
  let library = DEFAULT_LIBRARY_PATH;
  if (target === INTEL_MAC_BUN_TARGET) {
    library = INTEL_MAC_LIBRARY_PATH;
  }
  if (!(await buildLibraryIfStale(library, target))) {
    return undefined;
  }
  await Bun.write(`${stage}/${LIBRARY_FILE_NAME}`, Bun.file(library));
  return [LIBRARY_FILE_NAME];
};

const linkIntoStage = async (stage: string, name: string, targetName: string): Promise<boolean> => {
  const link = Bun.spawn(["ln", "-sf", targetName, `${stage}/${name}`], {
    stdout: "inherit",
    stderr: "inherit",
  });
  return (await link.exited) === 0;
};

const stageExecutables = async (
  built: readonly Executable[],
  input: {
    readonly stage: string;
    readonly target: BuildRequest["target"];
    readonly defines: readonly string[];
  },
): Promise<boolean> => {
  const isMulticall = built.some((executable) => executable.name === MULTICALL_NAME);
  if (isMulticall) {
    const compiled = await compile(
      { name: MULTICALL_NAME, entry: MULTICALL_ENTRY },
      { ...input, defines: [...input.defines, "--define", MULTICALL_DEFINE] },
    );
    if (!compiled) {
      return false;
    }
    for (const executable of built) {
      if (
        executable.name !== MULTICALL_NAME &&
        !(await linkIntoStage(input.stage, executable.name, MULTICALL_NAME))
      ) {
        return false;
      }
    }
    return true;
  }
  for (const executable of built) {
    if (!(await compile(executable, input))) {
      return false;
    }
  }
  return true;
};

const build = async (request: BuildRequest): Promise<boolean> => {
  const { out, built, target } = request;
  const stage = `${out}/.stage-${crypto.randomUUID()}`;
  try {
    const libraries = await stageLibrary(stage, request);
    if (libraries === undefined) {
      return false;
    }
    const services = await serviceFileNames();
    for (const name of services) {
      await Bun.write(`${stage}/${name}`, Bun.file(`${SERVICE_FILES.folder}${name}`));
    }
    const defines = buildIdentityDefines(ROOT, cliManifest.version);
    if (!(await stageExecutables(built, { stage, target, defines }))) {
      return false;
    }
    // The library first, so an executable that starts never finds an older library than the one it was built with.
    const supportFiles = [...libraries, ...services].map((name) => `${stage}/${name}`);
    if (!(supportFiles.length === 0 || (await moveInto(out, supportFiles)))) {
      return false;
    }
    if (
      built.some((executable) => executable.name === MULTICALL_NAME) &&
      !(await moveInto(out, [`${stage}/${MULTICALL_NAME}`]))
    ) {
      return false;
    }
    const remaining = built
      .filter((executable) => executable.name !== MULTICALL_NAME)
      .map((executable) => `${stage}/${executable.name}`);
    if (!(remaining.length === 0 || (await moveInto(out, remaining)))) {
      return false;
    }
    for (const name of [...libraries, ...built.map((executable) => executable.name), ...services]) {
      console.log(`${out}/${name}  ${Bun.file(`${out}/${name}`).size} bytes`);
    }
    return true;
  } finally {
    await removeFolder(stage);
  }
};

const main = async (): Promise<number> => {
  const args = Bun.argv.slice(2);
  if (!(await isOnPinnedBun(ROOT, "build", args))) {
    return UNPINNED_EXIT;
  }
  const programs = executables();
  const request = buildRequestOf(args, { defaultOut: DEFAULT_OUT, programs });
  if (request === undefined) {
    console.error(USAGE);
    const names = programs.map((executable) => executable.name);
    console.error(`programs: ${names.join(" ")}`);
    return 2;
  }
  const { out, target, archive } = request;
  if (target !== undefined && process.platform !== "darwin") {
    console.error("build: darwin-x86_64 needs a macOS host");
    return 2;
  }
  if (archive !== undefined) {
    return await buildArchive(out, {
      name: archive,
      pipeName: request.pipeArchive,
      isIntel: process.platform === "darwin" && (target !== undefined || process.arch === "x64"),
      buildIn: (folder: string) => build({ ...request, out: folder }),
      removeFolder,
    });
  }
  if (await build(request)) {
    return 0;
  }
  return 1;
};

process.exitCode = await main();
