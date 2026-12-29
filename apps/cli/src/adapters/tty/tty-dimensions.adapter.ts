import { hasErrorCode } from "@seatd/protocol/thrown-error";

/** What may part the two numbers of a size file: `80x24`, `80,24` or `80 24`. */
const SIZE_SEPARATORS = /[\s,x]+/u;
const EXPECTED_SIZE_FILE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "EISDIR",
  "ENXIO",
  "EIO",
  "ENODEV",
]);

/** The size `cols` and `rows` make, when both are numbers above zero. */
function positiveSize(cols: number, rows: number): TerminalDimensions | undefined {
  if (!(Number.isFinite(cols) && Number.isFinite(rows))) {
    return undefined;
  }
  if (cols <= 0 || rows <= 0) {
    return undefined;
  }
  return { cols, rows };
}

function readEnvColumnsRows(): TerminalDimensions | undefined {
  return positiveSize(Number(Bun.env.COLUMNS), Number(Bun.env.LINES ?? Bun.env.ROWS));
}

async function readDimensionsFromFile(sizeFilePath: string): Promise<TerminalDimensions | undefined> {
  try {
    const fileText = await Bun.file(sizeFilePath).text();
    const [cols, rows] = fileText.trim().split(SIZE_SEPARATORS);
    return positiveSize(Number(cols), Number(rows));
  } catch (error: unknown) {
    if (hasErrorCode(error, EXPECTED_SIZE_FILE_CODES)) {
      return undefined;
    }
    throw error;
  }
}

/** A terminal's size in character cells. */
export interface TerminalDimensions {
  readonly cols: number;
  readonly rows: number;
}

/**
 * The terminal's size: the size file when it names one and holds a size, else what standard output reports,
 * else `COLUMNS` and `LINES`. Output that is not a terminal has a size of 80 by 24, and a terminal that cannot
 * say its size has none.
 */
export async function readTerminalSize(input: {
  readonly sizeFile: string | undefined;
  readonly isOutputTty: boolean;
}): Promise<TerminalDimensions | undefined> {
  let size: TerminalDimensions | undefined;
  if (input.sizeFile !== undefined && input.sizeFile.length > 0) {
    size = await readDimensionsFromFile(input.sizeFile);
  }
  size ??= positiveSize(process.stdout.columns, process.stdout.rows) ?? readEnvColumnsRows();
  if (size === undefined && !input.isOutputTty) {
    return { cols: 80, rows: 24 };
  }
  return size;
}
