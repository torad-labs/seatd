/**
 * The program a launch runs: a bare name as the sandbox's own PATH finds it, or else as the host's does, by its full
 * path, since the sandbox's PATH does not name the folder it was found in.
 */
function resolvedProgram(program: string, path: string | undefined): string {
  if (program.includes("/")) {
    return program;
  }
  return Bun.which(program, Object.fromEntries([["PATH", path ?? ""]])) ?? Bun.which(program) ?? program;
}

export { resolvedProgram };
