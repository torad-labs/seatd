// The shapes the screen engine hands out and takes in. This file has no imports and no behavior.

export interface RioScreenOptions {
  readonly cols: number;
  readonly rows: number;
  /** Lines kept above the viewport. Defaults to 10,000. */
  readonly scrollback?: number;
  /**
   * The library to open. A path given here is the only place looked. Without one, a compiled
   * executable looks beside itself and source execution looks in the source tree (`findScreenLibrary`).
   */
  readonly libraryPath?: string;
}

export interface ScreenCursor {
  readonly x: number;
  readonly y: number;
}

export interface RioScreenCapture {
  readonly text: string;
  /** Older retained rows or bytes were omitted to satisfy the requested bounds. */
  readonly isTruncated: boolean;
}

export interface ScreenMode {
  readonly isAlternateScreen: boolean;
  readonly isCursorVisible: boolean;
  readonly isBracketedPaste: boolean;
}

/** How a cell names its color: the terminal default, a palette index, or packed RGB. */
export type RioScreenColorKind = 0 | 1 | 2;

/**
 * What one grid cell looks like, as the legacy viewport paint saw it
 * (`screen/Snapshot.kt:66-136`): the base character plus any zerowidth marks, the terminal width
 * (0 for a wide glyph's continuation, which owns no text), and the resolved style. `isDefault`
 * is true when the library judges the style untouched, with no color, foreground included, and no
 * attribute; it keys the paint's trailing-blank trim. Overline is the one seatd patch to the
 * vendored rio-vt, `StyleFlags::OVERLINE` (`1 << 13` there, `native/vendor/rio-vt/PATCHES.md`),
 * and the snapshot carries it in its attrs bit 8, which `isOverline` reads.
 */
export interface RioScreenCellStyle {
  readonly fgKind: RioScreenColorKind;
  readonly bgKind: RioScreenColorKind;
  readonly fg: number;
  readonly bg: number;
  readonly isBold: boolean;
  readonly isDim: boolean;
  readonly isItalic: boolean;
  readonly isUnderline: boolean;
  readonly isBlink: boolean;
  readonly isInverse: boolean;
  readonly isInvisible: boolean;
  readonly isStrikethrough: boolean;
  readonly isOverline: boolean;
  /** 0 none, 1 single, 2 double, 3 curly, 4 dotted, 5 dashed. */
  readonly underlineStyle: number;
  readonly underlineColorKind: RioScreenColorKind;
  readonly underlineColor: number;
  readonly isDefault: boolean;
}

export interface RioScreenCell {
  readonly text: string;
  readonly width: 0 | 1 | 2;
  readonly style: RioScreenCellStyle;
}

export type RioScreenCellRow = readonly RioScreenCell[];

/** One cursor a checkpoint redraws: where it stands, whether the next character wraps first, and its pen. */
export interface RioScreenCheckpointCursor {
  readonly x: number;
  readonly y: number;
  /** The last column was just written with autowrap on: the next printed character goes to the next row. */
  readonly isWrapPending: boolean;
  readonly pen: RioScreenCellStyle;
}

/**
 * What a redraw needs beyond the visible cells, the cursor, the modes and the pen: the state a program's next
 * bytes act on that no cell shows.
 */
export interface RioScreenCheckpoint {
  /**
   * False when the next bytes would act on state a redraw cannot say: the parser is inside a string it has
   * already acted on or one too long to keep, a character set other than ASCII is selected, or the tab stops
   * are not the defaults. A checkpoint of such a screen would diverge from the parser it replaces.
   */
  readonly isRedrawable: boolean;
  /** Autowrap (DECAWM). */
  readonly isAutowrap: boolean;
  /** Origin mode (DECOM): cursor addresses count from the scroll region's first row. */
  readonly isOriginMode: boolean;
  /** Insert mode (IRM). */
  readonly isInsertMode: boolean;
  /** The scroll region (DECSTBM) as zero-based rows: the first one and one past the last. */
  readonly scrollRegion: { readonly top: number; readonly bottom: number };
  readonly cursor: RioScreenCheckpointCursor;
  /** The cursor DECRC restores. */
  readonly savedCursor: RioScreenCheckpointCursor;
  /**
   * The bytes the parser has taken in part, from their first: the rest of a UTF-8 character, an escape, CSI
   * or OSC sequence. A redraw must be followed by them, so the bytes after it finish what the parser began.
   * Empty between sequences, and when `isRedrawable` is false.
   */
  readonly pending: Uint8Array;
  /**
   * The newest complete rows of the primary screen's scrollback, oldest first, whichever screen is active and
   * not counting the visible rows. At most 10,000 rows, and they stop once the rows alone reach the 128 KiB a
   * capture returns, so printing them above the visible rows on a blank screen of the same size makes a capture
   * truncate exactly when this screen's does.
   */
  readonly history: readonly string[];
  /** The primary screen under the alternate one, or undefined while the primary screen is active. */
  readonly primary: RioScreenPrimary | undefined;
}

/** The primary screen while a program draws on the alternate one: what leaving the alternate screen returns to. */
export interface RioScreenPrimary {
  readonly cursor: RioScreenCheckpointCursor;
  readonly cells: readonly RioScreenCellRow[];
}

/** What one tick did. Nothing at all unless `isFlushed`; `isDamaged` is what a feed's true means. */
export interface RioScreenTick {
  /** The tick parsed bytes a synchronized update had held back, so the cursor or modes may have moved. */
  readonly isFlushed: boolean;
  /** The visible text may have changed. */
  readonly isDamaged: boolean;
}

/** What the process runs from, which decides where its library is: beside the executable, or in the source tree. */
export type ScreenLibraryHome =
  | {
      /** A compiled executable carries its library beside it, in the folder `bun run build` made. */
      readonly kind: "compiled";
      readonly executablePath: string;
    }
  | {
      /** Source execution runs under the Bun binary, whose own folder is no place for the library. */
      readonly kind: "source";
      /** Where the source tree's build leaves the library. */
      readonly libraryPath: string;
    };

/** Where the library is looked for: one place, whichever of these says. */
export interface ScreenLibraryLookup {
  /** A path the operator named. It is the only place looked, so a typo is an error and never a quiet fallback. */
  readonly configuredPath: string | undefined;
  readonly home: ScreenLibraryHome;
}
