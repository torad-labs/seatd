/** The word that ends a program's options: every argument after it is an operand, never an option. */
const END_OF_OPTIONS = "--";

/** The arguments a program reads options from: those before the first `--`, or all of them when there is none. */
function optionsOf(args: readonly string[]): readonly string[] {
  const end = args.indexOf(END_OF_OPTIONS);
  if (end === -1) {
    return args;
  }
  return args.slice(0, end);
}

/** `args` with `added` after its options, so before a `--`, past which they would be operands. */
function withOptions(args: readonly string[], added: readonly string[]): readonly string[] {
  return args.toSpliced(optionsOf(args).length, 0, ...added);
}

export { optionsOf, withOptions };
