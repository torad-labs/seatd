/** A terminal's size in character cells. */
interface WindowSize {
  readonly cols: number;
  readonly rows: number;
}

/** What may part the two numbers of a size file: `80x24`, `80,24` or `80 24`. */
const SIZE_SEPARATORS = /[\s,x]+/u;
const EXPECTED_SIZE_FILE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "EISDIR",
]);

function isExpectedSizeFileError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return EXPECTED_SIZE_FILE_CODES.has(error.code);
  }
  return false;
}

/** The size `cols` and `rows` make, when both are numbers above zero. */
function positiveSize(cols: number, rows: number): WindowSize | undefined {
  if (!(Number.isFinite(cols) && Number.isFinite(rows))) {
    return undefined;
  }
  if (cols <= 0 || rows <= 0) {
    return undefined;
  }
  return { cols, rows };
}

function readEnvColumnsRows(): WindowSize | undefined {
  const columnsRaw = Bun.env.COLUMNS ?? process.env.COLUMNS;
  const linesRaw = Bun.env.LINES ?? Bun.env.ROWS ?? process.env.LINES ?? process.env.ROWS;
  if (columnsRaw === undefined || linesRaw === undefined) {
    return undefined;
  }
  return positiveSize(Number(columnsRaw), Number(linesRaw));
}

async function readDimensionsFromFile(sizeFilePath: string): Promise<WindowSize | undefined> {
  try {
    const fileText = await Bun.file(sizeFilePath).text();
    const trimmed = fileText.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const pieces = trimmed.split(SIZE_SEPARATORS);
    if (pieces.length < 2) {
      return undefined;
    }
    return positiveSize(Number(pieces[0]), Number(pieces[1]));
  } catch (error: unknown) {
    if (isExpectedSizeFileError(error)) {
      return undefined;
    }
    throw error;
  }
}

/** The size standard output reports, when it reports one. */
function readStdoutSize(): WindowSize | undefined {
  const stdoutColumns = process.stdout.columns;
  const stdoutRows = process.stdout.rows;
  if (
    typeof stdoutColumns === "number" &&
    typeof stdoutRows === "number" &&
    stdoutColumns > 0 &&
    stdoutRows > 0
  ) {
    return { cols: stdoutColumns, rows: stdoutRows };
  }
  return undefined;
}

/**
 * The terminal's size: the size file when it names one and holds a size, else what standard output reports,
 * else `COLUMNS` and `LINES`. Output that is not a terminal has a size of 80 by 24, and a terminal that cannot
 * say its size has none.
 */
export async function readTerminalSize(input: {
  readonly sizeFile: string | undefined;
  readonly isOutputTty: boolean;
}): Promise<WindowSize | undefined> {
  const overridePath = input.sizeFile;
  if (overridePath !== undefined && overridePath.length > 0) {
    const fromFile = await readDimensionsFromFile(overridePath);
    if (fromFile !== undefined) {
      return fromFile;
    }
  }
  const fromStdout = readStdoutSize();
  if (fromStdout !== undefined) {
    return fromStdout;
  }
  const fromEnv = readEnvColumnsRows();
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  if (!input.isOutputTty) {
    return { cols: 80, rows: 24 };
  }
  return undefined;
}
