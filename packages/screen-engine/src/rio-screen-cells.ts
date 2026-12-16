// Decodes the cell snapshot sd_cells writes into rows of cells. A short or mistyped buffer throws.
import type {
  RioScreenCell,
  RioScreenCellRow,
  RioScreenCellStyle,
  RioScreenCheckpoint,
  RioScreenCheckpointCursor,
  RioScreenColorKind,
} from "./rio-screen.types.ts";

// sd_cells attribute bits, in the native snapshot's order.
const ATTR_BOLD = 1;
const ATTR_DIM = 2;
const ATTR_ITALIC = 4;
const ATTR_UNDERLINE = 8;
const ATTR_BLINK = 16;
const ATTR_INVERSE = 32;
const ATTR_INVISIBLE = 64;
const ATTR_STRIKETHROUGH = 128;
const ATTR_OVERLINE = 256;

const COLOR_DEFAULT = 0;
/** The legacy DEFAULT sentinel for a color the cell does not carry (`screen/Snapshot.kt:90-95`). */
const NO_COLOR = -1;
const MAX_UNDERLINE_STYLE = 5;

// sd_cells packs each field little-endian, so the reader steps by the field's own size.
const U32_BYTES = 4;
const U16_BYTES = 2;

const decoder = new TextDecoder();

function decodeWidth(value: number): 0 | 1 | 2 {
  if (value === 0 || value === 1 || value === 2) {
    return value;
  }
  throw new Error(`the screen engine sent a cell width of ${value}`);
}

function decodeColorKind(value: number): RioScreenColorKind {
  if (value === 0 || value === 1 || value === 2) {
    return value;
  }
  throw new Error(`the screen engine sent a color kind of ${value}`);
}

/** Where a decode stands in a snapshot: its bytes, a view over them, and the offset of the next field. */
interface CellReader {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  offset: number;
}

function readU32(reader: CellReader): number {
  const value = reader.view.getUint32(reader.offset, true);
  reader.offset += U32_BYTES;
  return value;
}

function readU16(reader: CellReader): number {
  const value = reader.view.getUint16(reader.offset, true);
  reader.offset += U16_BYTES;
  return value;
}

function readU8(reader: CellReader): number {
  const value = reader.view.getUint8(reader.offset);
  reader.offset += 1;
  return value;
}

/** The color a cell names, or the legacy's sentinel when its kind is the terminal default. */
function colorOf(kind: RioScreenColorKind, value: number): number {
  if (kind === COLOR_DEFAULT) {
    return NO_COLOR;
  }
  return value;
}

/** Decodes the style layout shared by sd_cells and sd_pen. */
function readStyle(reader: CellReader): RioScreenCellStyle {
  const fgKind = decodeColorKind(readU8(reader));
  const fg = readU32(reader);
  const bgKind = decodeColorKind(readU8(reader));
  const bg = readU32(reader);
  const attrs = readU16(reader);
  const underlineStyle = readU8(reader);
  if (underlineStyle < 0 || underlineStyle > MAX_UNDERLINE_STYLE) {
    throw new Error(`the screen engine sent an underline style of ${underlineStyle}`);
  }
  const underlineColorKind = decodeColorKind(readU8(reader));
  const underlineColor = readU32(reader);
  const hasAttrs = readU8(reader);
  return {
    fgKind,
    bgKind,
    fg: colorOf(fgKind, fg),
    bg: colorOf(bgKind, bg),
    isBold: (attrs & ATTR_BOLD) !== 0,
    isDim: (attrs & ATTR_DIM) !== 0,
    isItalic: (attrs & ATTR_ITALIC) !== 0,
    isUnderline: (attrs & ATTR_UNDERLINE) !== 0,
    isBlink: (attrs & ATTR_BLINK) !== 0,
    isInverse: (attrs & ATTR_INVERSE) !== 0,
    isInvisible: (attrs & ATTR_INVISIBLE) !== 0,
    isStrikethrough: (attrs & ATTR_STRIKETHROUGH) !== 0,
    isOverline: (attrs & ATTR_OVERLINE) !== 0,
    underlineStyle,
    underlineColorKind,
    underlineColor: colorOf(underlineColorKind, underlineColor),
    isDefault: hasAttrs === 0,
  };
}

/** Decodes one cell of an sd_cells snapshot, and leaves the reader at the next. */
function readCell(reader: CellReader): RioScreenCell {
  const textLength = readU32(reader);
  const text = decoder.decode(reader.bytes.subarray(reader.offset, reader.offset + textLength));
  reader.offset += textLength;
  const width = decodeWidth(readU8(reader));
  return { text, width, style: readStyle(reader) };
}

// sd_checkpoint's flag bits, and the sizes of the fixed parts of its layout.
const FLAG_AUTOWRAP = 1;
const FLAG_ORIGIN_MODE = 2;
const FLAG_INSERT_MODE = 4;
const FLAG_ALTERNATE_SCREEN = 8;

function readCursor(reader: CellReader): RioScreenCheckpointCursor {
  const x = readU16(reader);
  const y = readU16(reader);
  const isWrapPending = readU8(reader) === 1;
  return { x, y, isWrapPending, pen: readStyle(reader) };
}

/** Decodes sd_pen's one exact style record. */
export function decodePen(bytes: Uint8Array): RioScreenCellStyle {
  const reader: CellReader = {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    offset: 0,
  };
  const pen = readStyle(reader);
  if (reader.offset !== bytes.byteLength) {
    throw new Error(`the screen engine sent ${bytes.byteLength} pen bytes, expected ${reader.offset}`);
  }
  return pen;
}

/** Decodes an sd_cells snapshot into rows of cells. A short or mistyped buffer throws. */
export function decodeCells(bytes: Uint8Array): RioScreenCellRow[] {
  const reader: CellReader = {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    offset: 0,
  };
  const cols = readU32(reader);
  const rows = readU32(reader);
  const grid: RioScreenCellRow[] = [];
  for (let row = 0; row < rows; row += 1) {
    const cells: RioScreenCell[] = [];
    for (let col = 0; col < cols; col += 1) {
      cells.push(readCell(reader));
    }
    grid.push(cells);
  }
  return grid;
}

/** Decodes an sd_checkpoint report. A short or mistyped buffer throws. */
export function decodeCheckpoint(bytes: Uint8Array): RioScreenCheckpoint {
  const reader: CellReader = {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    offset: 0,
  };
  const isRedrawable = readU8(reader) === 1;
  const flags = readU8(reader);
  const top = readU16(reader);
  const bottom = readU16(reader);
  const cursor = readCursor(reader);
  const savedCursor = readCursor(reader);
  const pendingLength = readU16(reader);
  const pending = bytes.slice(reader.offset, reader.offset + pendingLength);
  reader.offset += pendingLength;
  const historyCount = readU32(reader);
  const historyLength = readU32(reader);
  const historyText = decoder.decode(bytes.subarray(reader.offset, reader.offset + historyLength));
  reader.offset += historyLength;
  let history: string[] = [];
  if (historyCount > 0) {
    history = historyText.slice(0, -1).split("\n");
  }
  if (history.length !== historyCount && historyCount > 0) {
    throw new Error(`the screen engine sent ${history.length} history rows, expected ${historyCount}`);
  }
  let primary: RioScreenCheckpoint["primary"];
  if ((flags & FLAG_ALTERNATE_SCREEN) !== 0) {
    const primaryCursor = readCursor(reader);
    primary = { cursor: primaryCursor, cells: decodeCells(bytes.subarray(reader.offset)) };
    reader.offset = bytes.byteLength;
  }
  if (reader.offset !== bytes.byteLength) {
    throw new Error(`the screen engine sent ${bytes.byteLength} checkpoint bytes, expected ${reader.offset}`);
  }
  return {
    isRedrawable,
    isAutowrap: (flags & FLAG_AUTOWRAP) !== 0,
    isOriginMode: (flags & FLAG_ORIGIN_MODE) !== 0,
    isInsertMode: (flags & FLAG_INSERT_MODE) !== 0,
    scrollRegion: { top, bottom },
    cursor,
    savedCursor,
    pending,
    history,
    primary,
  };
}
