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
