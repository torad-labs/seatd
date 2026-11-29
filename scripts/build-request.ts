const INTEL_MAC_BUN_TARGET = "bun-darwin-x64";
const TRAILING_SLASHES = /\/+$/u;
// The pack-release.sh archive name grammar, checked before starting a build.
const ARCHIVE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u;

interface Executable {
  readonly name: string;
  /** Relative to the repository root. */
  readonly entry: string;
}

interface BuildRequest {
  readonly out: string;
  readonly built: readonly Executable[];
  readonly target: typeof INTEL_MAC_BUN_TARGET | undefined;
  readonly archive: string | undefined;
  readonly pipeArchive: string | undefined;
}

const outFolderOf = (folder: string | undefined): string | undefined => {
  if (folder?.startsWith("/") !== true) {
    return undefined;
  }
  const trimmed = folder.replace(TRAILING_SLASHES, "");
  if (trimmed === "") {
    return undefined;
  }
  return trimmed;
};

// The programs named, in the build's own order, or every program if none are named.
const programsOf = (
  names: readonly string[],
  all: readonly Executable[],
): readonly Executable[] | undefined => {
  if (names.length === 0) {
    return all;
  }
  const known = new Set(all.map((executable) => executable.name));
  if (!names.every((name) => known.has(name))) {
    return undefined;
  }
  return all.filter((executable) => names.includes(executable.name));
};

function buildRequestOf(
  args: readonly string[],
  options: { readonly defaultOut: string; readonly programs: readonly Executable[] },
): BuildRequest | undefined {
  let out: string | undefined = options.defaultOut;
  let names = args;
  if (args[0] === "--out") {
    out = outFolderOf(args[1]);
    names = args.slice(2);
  }
  let archive: string | undefined;
  if (names[0] === "--archive") {
    [, archive] = names;
    if (archive === undefined || !ARCHIVE_NAME.test(archive)) {
      return undefined;
    }
    names = names.slice(2);
  }
  let pipeArchive: string | undefined;
  if (names[0] === "--pipe-archive") {
    [, pipeArchive] = names;
    if (
      archive === undefined ||
      pipeArchive === undefined ||
      !ARCHIVE_NAME.test(pipeArchive) ||
      pipeArchive === archive
    ) {
      return undefined;
    }
    names = names.slice(2);
  }
  let target: BuildRequest["target"];
  if (names[0] === `--target=${INTEL_MAC_BUN_TARGET}`) {
    target = INTEL_MAC_BUN_TARGET;
    names = names.slice(1);
  }
  const built = programsOf(names, options.programs);
  if (
    out === undefined ||
    built === undefined ||
    (pipeArchive !== undefined && !built.some(({ name }) => name === "seatd-pipe"))
  ) {
    return undefined;
  }
  return { out, built, target, archive, pipeArchive };
}

export { type BuildRequest, buildRequestOf, type Executable, INTEL_MAC_BUN_TARGET };
