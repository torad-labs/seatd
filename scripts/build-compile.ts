import type { BuildRequest, Executable } from "./build-request.ts";
import { RUNNING_BUN } from "./bun-pin.ts";

const ROOT = Bun.fileURLToPath(new URL("..", import.meta.url));

// A seat or CLI can start in an untrusted directory. Never load its .env or bunfig.toml.
const COMPILE_FLAGS = [
  "--compile",
  "--sourcemap=inline",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];

export const compile = async (
  executable: Executable,
  { stage, target, defines }: { stage: string; target: BuildRequest["target"]; defines: readonly string[] },
): Promise<boolean> => {
  const outfile = `${stage}/${executable.name}`;
  // Handle Bun's node link before any application module runs, in compiled builds only.
  const entry = `${outfile}.entry.ts`;
  const imports = ["scripts/compiled-as-bun.ts", executable.entry].map(
    (path) => `import ${JSON.stringify(`${ROOT}${path}`)};\n`,
  );
  await Bun.write(entry, imports.join(""));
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
