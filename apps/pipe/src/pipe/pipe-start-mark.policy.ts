import { type EscapeEnv, trimmedBaseOf } from "./pipe-escape.policy.ts";

/*
 * The start mark: how a program that ran and ended before the launcher saw it in its containment is told from a
 * wrapper that could not make the containment (32-pipe-seats.md section 2). Both can exit 1, so the exit says
 * nothing. The wrapper runs the marking command only once it has made the containment, and that command leaves the
 * mark and then becomes the program, so with no mark the program never ran.
 */

/** What ends a wrapper's own options: the command it becomes comes after it. */
const OPTIONS_END = "--";

/**
 * `argv` with the marking command first inside the containment, before whatever else the wrapper runs on the way to
 * the program, so that one that cannot run the program still exits as it always has. Undefined where the wrapper does
 * not say where its own options end.
 */
function markedArgvOf(
  argv: readonly string[],
  options: { readonly wrapper: readonly string[]; readonly mark: readonly string[] },
): readonly string[] | undefined {
  const at = options.wrapper.indexOf(OPTIONS_END);
  if (at < 0) {
    return undefined;
  }
  return [...argv.slice(0, at + 1), ...options.mark, ...argv.slice(at + 1)];
}

/** Where a mark's folder is made: the user's runtime folder, or else a temp folder. */
function startMarkDirPrefixOf(env: EscapeEnv): string {
  const bases = [env.XDG_RUNTIME_DIR, env.TMPDIR].map((base) => trimmedBaseOf(base ?? ""));
  return `${bases.find((base) => base.length > 0) ?? "/tmp"}/seatd-pipe-start-`;
}

export { markedArgvOf, startMarkDirPrefixOf };
