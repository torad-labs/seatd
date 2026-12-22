/** Pure parser for `seatd-pipe --read-v2 DIR [--after SEQ | --range A:B | --snapshot [SEQ]]`. */

type ReadV2Mode =
  | { readonly mode: "after"; readonly cursorSeq: number }
  | { readonly mode: "range"; readonly fromSeq: number; readonly toSeq: number }
  | { readonly mode: "snapshot"; readonly seq?: number };

interface ReadV2Options {
  readonly directory: string;
  readonly request: ReadV2Mode;
  /** What puts the frames in the reader's own words: a translator's name, or its definition as JSON. */
  readonly translator?: string;
}

const READ_V2_USAGE =
  "usage: seatd-pipe --read-v2 /absolute/journal/directory [--after SEQ | --range FROM:TO | --snapshot [SEQ]] [--translator NAME]";

const NON_NEGATIVE_INTEGER = /^[0-9]+$/u;
const MODE_FLAG_ARGS = 3;
const SNAPSHOT_ONLY_ARGS = 2;
const TRANSLATOR_ARGS = 2;

function parseWholeNumber(text: string | undefined): number | undefined {
  if (text === undefined || !NON_NEGATIVE_INTEGER.test(text)) {
    return undefined;
  }
  const parsed = Number(text);
  if (Number.isSafeInteger(parsed)) {
    return parsed;
  }
  return undefined;
}

function parseRangeSpec(
  text: string | undefined,
): { readonly fromSeq: number; readonly toSeq: number } | undefined {
  if (text === undefined) {
    return undefined;
  }
  const colon = text.indexOf(":");
  if (colon <= 0 || colon === text.length - 1 || text.indexOf(":", colon + 1) !== -1) {
    return undefined;
  }
  const fromSeq = parseWholeNumber(text.slice(0, colon));
  const toSeq = parseWholeNumber(text.slice(colon + 1));
  if (fromSeq === undefined || toSeq === undefined || fromSeq < 1 || toSeq < fromSeq) {
    return undefined;
  }
  return { fromSeq, toSeq };
}

function parseReadV2Mode(
  flag: string | undefined,
  value: string | undefined,
  argCount: number,
): ReadV2Mode | undefined {
  if (flag === "--after" && argCount === MODE_FLAG_ARGS) {
    const cursorSeq = parseWholeNumber(value);
    if (cursorSeq !== undefined) {
      return { mode: "after", cursorSeq };
    }
    return undefined;
  }
  if (flag === "--range" && argCount === MODE_FLAG_ARGS) {
    const bounds = parseRangeSpec(value);
    if (bounds !== undefined) {
      return { mode: "range", ...bounds };
    }
    return undefined;
  }
  if (flag === "--snapshot" && argCount === SNAPSHOT_ONLY_ARGS) {
    return { mode: "snapshot" };
  }
  if (flag === "--snapshot" && argCount === MODE_FLAG_ARGS) {
    const seq = parseWholeNumber(value);
    if (seq !== undefined) {
      return { mode: "snapshot", seq };
    }
  }
  return undefined;
}

/** A translator comes last, and reads frames, which a snapshot is not. */
function parseReadV2Args(args: readonly string[]): ReadV2Options | "usage" {
  if (args.at(-TRANSLATOR_ARGS) !== "--translator") {
    return parsePlainReadV2Args(args);
  }
  const translator = args.at(-1);
  const plain = parsePlainReadV2Args(args.slice(0, -TRANSLATOR_ARGS));
  if (plain === "usage" || plain.request.mode === "snapshot" || translator === undefined) {
    return "usage";
  }
  return { ...plain, translator };
}

function parsePlainReadV2Args(args: readonly string[]): ReadV2Options | "usage" {
  const [directory, flag, value] = args;
  if (directory === undefined || !directory.startsWith("/")) {
    return "usage";
  }
  if (args.length === 1) {
    return { directory, request: { mode: "after", cursorSeq: 0 } };
  }
  const request = parseReadV2Mode(flag, value, args.length);
  if (request === undefined) {
    return "usage";
  }
  return { directory, request };
}

export type { ReadV2Mode, ReadV2Options };
export { parseReadV2Args, READ_V2_USAGE };
