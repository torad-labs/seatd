// The compile step of scripts/build.ts: one executable, from its entry, with `bun build --compile`.
import type { BuildRequest, Executable } from "./build-request.ts";
import { RUNNING_BUN } from "./bun-pin.ts";

const ROOT = Bun.fileURLToPath(new URL("..", import.meta.url));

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

/** What every compiled executable runs before its own entry: started as `node` or `bun`, it is Bun. */
const AS_BUN_ENTRY = "scripts/compiled-as-bun.ts";

/**
 * Writes the entry `executable` is compiled from into the build's staging folder, which goes with it: the program's
 * own, behind `AS_BUN_ENTRY`. Modules run in the order they are imported, so nothing of the program runs before that
 * one has let it, in every executable, whatever its entry.
 */
const stagedEntry = async (stage: string, executable: Executable): Promise<string> => {
  const entry = `${stage}/${executable.name}.entry.ts`;
  const imports = [AS_BUN_ENTRY, executable.entry].map(
    (path) => `import ${JSON.stringify(`${ROOT}${path}`)};\n`,
  );
  await Bun.write(entry, imports.join(""));
  return entry;
};

/** Compiles one executable. A failure prints what the compiler said, which is nothing on success. */
export const compile = async (
  executable: Executable,
  { stage, target, defines }: { stage: string; target: BuildRequest["target"]; defines: readonly string[] },
): Promise<boolean> => {
  const outfile = `${stage}/${executable.name}`;
  const entry = await stagedEntry(stage, executable);
  const command = [RUNNING_BUN, "build", ...COMPILE_FLAGS, ...defines, entry, "--outfile", outfile];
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
