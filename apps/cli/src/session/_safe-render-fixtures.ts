import { SafeRenderParser } from "./safe-render.policy.ts";
import { MAX_CONTROL_LENGTH, MAX_CSI_LENGTH } from "./terminal-units.policy.ts";

/** What the `--safe` sanitizer's tests share: the control characters they build sequences from, and parsers to run them. */

export const ESC = "\u001b";
export const CSI = `${ESC}[`;
export const OSC = `${ESC}]`;
export const BEL = "\u0007";
export const CAN = "\u0018";
export const SUB = "\u001a";
export const ST = `${ESC}\\`;

/** The one-unit C1 controls a terminal may send in place of the escape pair that opens or ends a sequence. */
export const C1_CSI = "\u009b";
export const C1_DCS = "\u0090";
export const C1_OSC = "\u009d";
export const C1_ST = "\u009c";

/** `text` over again until a control string that holds it, introducer and all, is past its cap. */
export function pastTheControlCap(text: string): string {
  return text.repeat(Math.ceil(MAX_CONTROL_LENGTH / text.length));
}

/** `parameters` over again until a CSI that holds them, introducer and all, is past its cap. */
export function pastTheCsiCap(parameters: string): string {
  return parameters.repeat(Math.ceil(MAX_CSI_LENGTH / parameters.length));
}

/** The text a sequence leaves once the parser has taken in each of the pieces in turn, as chunks of a terminal's output. */
export function renderInPieces(parser: SafeRenderParser, pieces: readonly string[]): string {
  return pieces.map((piece) => parser.render(piece)).join("");
}

/** One drop the parser reported: the family of the sequence and how long it was, never what it held. */
export interface BlockedReport {
  readonly family: string;
  readonly length: number;
}

export interface ReportingParser {
  readonly parser: SafeRenderParser;
  /** Each drop the parser has reported so far, in order. */
  readonly reports: BlockedReport[];
}

/** A `--safe` parser that keeps each drop it reports. */
export function reportingParser(): ReportingParser {
  const reports: BlockedReport[] = [];
  const parser = new SafeRenderParser({
    isSafe: true,
    onBlocked: (family: string, length: number): void => {
      reports.push({ family, length });
    },
  });
  return { parser, reports };
}
