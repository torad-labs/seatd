/** Coordinates and encoding belonging to a completed viewport paint, never the seat's newer cursor. */
interface ViewportInput {
  readonly col: number;
  readonly row: number;
  readonly mouseEncoding: "legacy" | "utf8" | "sgr";
}

type ViewportPaintPhase = "start" | "end" | "complete";

interface ViewportBounds {
  readonly cols: number;
  readonly rows: number;
}

const ESC = 27;
const OFFSET = 32;
const LEGACY_MAX = 223;
const UTF8_MAX = 2015;
const MAX_REPORT_BYTES = 64;
const ASCII_LIMIT = 128;
const UTF8_LEAD_MIN = 194;
const UTF8_LEAD_MAX = 223;
const UTF8_LEAD_OFFSET = 192;
const UTF8_CONTINUATION_MAX = 191;
const UTF8_CONTINUATION_RADIX = 64;
const CSI_BRACKET = 91;
const LEGACY_FINAL = 77;
const LEGACY_PREFIX = [ESC, CSI_BRACKET, LEGACY_FINAL] as const;
const LEGACY_FIELDS = 3;
const START_PASTE = "\u001b[200~";
const END_PASTE = "\u001b[201~";
const SGR_REPORT = /^(?<button>\d+);(?<col>\d+);(?<row>\d+)(?<end>[Mm])$/u;
const SGR_PARTIAL = /^[\d;]*$/u;
const encoder = new TextEncoder();

function unit(bytes: readonly number[], index: number, isUtf8: boolean): [number, number] | undefined {
  const first = bytes[index];
  if (first === undefined) {
    return undefined;
  }
  if (!isUtf8 || first < ASCII_LIMIT) {
    return [first, 1];
  }
  const second = bytes[index + 1];
  if (second === undefined) {
    return undefined;
  }
  if (
    first < UTF8_LEAD_MIN ||
    first > UTF8_LEAD_MAX ||
    second < ASCII_LIMIT ||
    second > UTF8_CONTINUATION_MAX
  ) {
    return [first, 1];
  }
  return [(first - UTF8_LEAD_OFFSET) * UTF8_CONTINUATION_RADIX + second - ASCII_LIMIT, 2];
}

function isOutsideViewport(
  point: { readonly col: number; readonly row: number },
  bounds: ViewportBounds | undefined,
): boolean {
  return (
    bounds !== undefined &&
    (point.col < 1 || point.row < 1 || point.col > bounds.cols || point.row > bounds.rows)
  );
}

function legacyReport(
  bytes: readonly number[],
  viewport: ViewportInput,
  options: { readonly isUtf8: boolean; readonly bounds: ViewportBounds | undefined },
): Uint8Array | undefined {
  const values: number[] = [];
  let index = LEGACY_PREFIX.length;
  for (let count = 0; count < LEGACY_FIELDS; count += 1) {
    const decoded = unit(bytes, index, options.isUtf8);
    if (decoded === undefined) {
      return undefined;
    }
    const [value, size] = decoded;
    values.push(value);
    index += size;
  }
  const button = values[0] ?? 0;
  const point = { col: (values[1] ?? 0) - OFFSET, row: (values[2] ?? 0) - OFFSET };
  if (isOutsideViewport(point, options.bounds)) {
    return new Uint8Array();
  }
  const col = point.col + viewport.col;
  const row = point.row + viewport.row;
  let maximum = LEGACY_MAX;
  if (viewport.mouseEncoding === "utf8") {
    maximum = UTF8_MAX;
  }
  // An unrepresentable target must not select a different cell by wrapping or clamping.
  if (col < 1 || row < 1 || col > maximum || row > maximum) {
    return new Uint8Array();
  }
  if (viewport.mouseEncoding === "utf8") {
    return encoder.encode(`\u001b[M${String.fromCodePoint(button, col + OFFSET, row + OFFSET)}`);
  }
  return Uint8Array.of(...LEGACY_PREFIX, button, col + OFFSET, row + OFFSET);
}

/** Bounded streaming mouse translation. All other bytes, including bracketed paste bodies, pass literally. */
export class ViewportMouseMapper {
  #viewport: ViewportInput | undefined;
  #reportViewport: ViewportInput | undefined;
  #bounds: ViewportBounds | undefined;
  #reportBounds: ViewportBounds | undefined;
  #isReportSuppressed = false;
  #pending: number[] = [];
  #emitted = 0;
  #paintDepth = 0;
  #isGeometryInvalid = false;
  #sourceMouseEncoding: ViewportInput["mouseEncoding"] | undefined;
  readonly #paste = { isActive: false };

  update(viewport: ViewportInput, bounds?: ViewportBounds): void {
    this.#viewport = viewport;
    this.#bounds = bounds;
  }

  invalidateGeometry(): void {
    this.#isGeometryInvalid = true;
    this.#viewport ??= { col: 0, row: 0, mouseEncoding: "legacy" };
  }

  restoreGeometry(): void {
    this.#isGeometryInvalid = false;
  }

  beginPaint(): void {
    this.#paintDepth += 1;
    this.#viewport ??= { col: 0, row: 0, mouseEncoding: "legacy" };
  }

  completePaint(viewport: ViewportInput, bounds?: ViewportBounds): void {
    this.update(viewport, bounds);
    this.#paintDepth = Math.max(0, this.#paintDepth - 1);
  }

  get hasPending(): boolean {
    return this.#pending.length > this.#emitted;
  }

  get hasPendingMouseReport(): boolean {
    const text = String.fromCharCode(...this.#pending);
    return text.startsWith("\u001b[M") || text.startsWith("\u001b[<");
  }

  flush(): Uint8Array {
    // Release literal bytes without forgetting a marker split across input reads or a timer.
    const result = Uint8Array.from(this.#pending.slice(this.#emitted));
    this.#emitted = this.#pending.length;
    return result;
  }

  accept(
    bytes: Uint8Array,
    options?: { readonly sourceMouseEncoding: ViewportInput["mouseEncoding"] },
  ): Uint8Array {
    if (this.#viewport === undefined) {
      return bytes;
    }
    const output: number[] = [];
    for (const byte of bytes) {
      if (byte === ESC && this.#pending.length > 0) {
        output.push(...this.flush());
        this.#pending = [];
        this.#emitted = 0;
      }
      if (byte !== ESC && this.#pending.length === 0) {
        output.push(byte);
      } else {
        this.startReport(options?.sourceMouseEncoding);
        this.#pending.push(byte);
        const result = this.readPending();
        if (result !== undefined) {
          output.push(...result);
          this.#pending = [];
          this.#emitted = 0;
        }
      }
    }
    return Uint8Array.from(output);
  }

  private startReport(sourceMouseEncoding: ViewportInput["mouseEncoding"] | undefined): void {
    if (this.#pending.length === 0) {
      // Every byte belongs to the crop and suppression state at the report's start.
      this.#reportViewport = this.#viewport;
      this.#reportBounds = this.#bounds;
      this.#isReportSuppressed = this.#paintDepth > 0 || this.#isGeometryInvalid;
      this.#sourceMouseEncoding = sourceMouseEncoding ?? this.#viewport?.mouseEncoding;
    }
  }

  private readPending(): Uint8Array | undefined {
    const text = String.fromCharCode(...this.#pending);
    const delimiter = this.readPasteDelimiter(text);
    if (delimiter !== undefined) {
      return delimiter;
    }
    if ([START_PASTE, END_PASTE, "\u001b[<", "\u001b[M"].some((prefix) => prefix.startsWith(text))) {
      return undefined;
    }
    const viewport = this.#reportViewport;
    if (
      this.#paste.isActive ||
      viewport === undefined ||
      this.#emitted > LEGACY_PREFIX.length ||
      this.#pending.length > MAX_REPORT_BYTES
    ) {
      return this.flush();
    }
    if (text.startsWith("\u001b[M")) {
      const report = legacyReport(this.#pending, viewport, {
        isUtf8: this.#sourceMouseEncoding === "utf8",
        bounds: this.#reportBounds,
      });
      if (report !== undefined && this.#isReportSuppressed) {
        return new Uint8Array();
      }
      return report?.subarray(this.#emitted);
    }
    if (text.startsWith("\u001b[<")) {
      return this.sgrReport(text, viewport);
    }
    return this.flush();
  }

  private readPasteDelimiter(text: string): Uint8Array | undefined {
    if (text === START_PASTE || text === END_PASTE) {
      this.#paste.isActive = text === START_PASTE;
      return this.flush();
    }
    return undefined;
  }

  private sgrReport(text: string, viewport: ViewportInput): Uint8Array | undefined {
    const body = text.slice(LEGACY_PREFIX.length);
    const match = SGR_REPORT.exec(body)?.groups;
    if (match !== undefined) {
      if (this.#isReportSuppressed) {
        return new Uint8Array();
      }
      const point = { col: Number(match.col), row: Number(match.row) };
      if (isOutsideViewport(point, this.#reportBounds)) {
        return new Uint8Array();
      }
      const col = point.col + viewport.col;
      const row = point.row + viewport.row;
      if (col < 1 || row < 1 || !Number.isSafeInteger(col) || !Number.isSafeInteger(row)) {
        return new Uint8Array();
      }
      return encoder.encode(`\u001b[<${match.button};${col};${row}${match.end}`).subarray(this.#emitted);
    }
    if (SGR_PARTIAL.test(body)) {
      return undefined;
    }
    return this.flush();
  }
}

export type { ViewportBounds, ViewportInput, ViewportPaintPhase };
