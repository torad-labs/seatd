import { type SafeRenderOptions, SafeRenderParser } from "./safe-render.policy.ts";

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

/** A cap small enough for a few units to pass it, on a control string or on a CSI. */
export const SMALL_CAP = 8;

/** How many times a unit repeats to put a CSI past `SMALL_CAP`: its parameters then run twelve units or more. */
export const CSI_REPEATS_PAST_THE_CAP = 12;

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

/** A `--safe` parser, with the caps a test gives it, that keeps each drop it reports. */
export function reportingParser(
  limits: Pick<SafeRenderOptions, "maxCsiLength" | "maxControlLength"> = {},
): ReportingParser {
  const reports: BlockedReport[] = [];
  const parser = new SafeRenderParser({
    isSafe: true,
    ...limits,
    onBlocked: (family: string, length: number): void => {
      reports.push({ family, length });
    },
  });
  return { parser, reports };
}
