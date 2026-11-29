import type { CliEnvironment, Output, OutWrite, StreamFacts } from "../cli/cli-environment.types.ts";
import { terminalSafeOutput } from "../cli/terminal-safe.policy.ts";
import { type ColorChoice, type Looks, lookOf } from "./look.policy.ts";
import { paint } from "./paint.policy.ts";
import type { Line } from "./rich-line.types.ts";

/** A stream the environment says nothing about: not a terminal. */
const NOT_A_TERMINAL: StreamFacts = Object.freeze({ isTty: false, columns: undefined });

/**
 * How each of the environment's streams is drawn under the `--color` choice. What prints under `--json` is for a
 * script, so it is never colored, whatever `--color` says.
 */
export function looksFor(
  environment: CliEnvironment,
  options: { readonly color: ColorChoice; readonly isJson: boolean },
): Looks {
  const { env, streams } = environment;
  let choice = options.color;
  if (options.isJson) {
    choice = "never";
  }
  return {
    out: lookOf({ env, choice, stream: streams?.out ?? NOT_A_TERMINAL }),
    err: lookOf({ env, choice, stream: streams?.err ?? NOT_A_TERMINAL }),
  };
}

/**
 * A sink that prints text lines as `terminalSafeOutput` does and styled lines painted for their stream.
 * The paint escapes every piece's text itself, so a styled line reaches the stream with only the color
 * the paint added.
 */
export function styledOutput(output: Output, looks: Looks): Output {
  let styled: Output = {
    ...terminalSafeOutput(output),
    outLine: (line: Line): void => output.out(paint(line, looks.out)),
    errLine: (line: Line): void => output.err(paint(line, looks.err)),
  };
  if (output.writeOut !== undefined) {
    const writeOut = output.writeOut.bind(output);
    styled = { ...styled, writeOutLine: (line: Line): Promise<OutWrite> => writeOut(paint(line, looks.out)) };
  }
  if (output.drawErr === undefined) {
    return styled;
  }
  // A spinner draws only its own glyphs and figures, so its text is passed on as it is.
  return { ...styled, drawErr: output.drawErr.bind(output) };
}
