import type { GridSize } from "#kernel/grid-size.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** A frame's hash, a u32 inside the daemon; the protocol codec renders it as hex (05-ports.md, Screen). */
export type ScreenHash = number;

export interface ScreenCapture {
  readonly text: string;
  readonly isTruncated: boolean;
}

/** Where the cursor sits in the canonical grid, zero-based. */
export interface CursorPosition {
  readonly col: number;
  readonly row: number;
}

/** The modes a client has to mirror to render a seat faithfully (`screen/Snapshot.kt`, rio `sd_mode`). */
export interface TerminalModes {
  readonly isAlternateScreen: boolean;
  readonly isCursorVisible: boolean;
  readonly isBracketedPaste: boolean;
}

/** What one `feed` changed. `isDamaged` false means `hash()` returns what it returned before. */
export interface FeedOutcome {
  readonly isDamaged: boolean;
}

/**
 * What one `tick` did. `isFlushed` false means it parsed nothing, so nothing a reader can see
 * moved: no text, no cursor, no mode. `isFlushed` true with `isDamaged` false is a flush that
 * moved only the cursor or a mode.
 */
export interface TickOutcome extends FeedOutcome {
  readonly isFlushed: boolean;
}

/** When a seat's screen opened and its program last drew, epoch ms; no `lastOutputAt` until it draws. */
export interface ScreenActivity {
  readonly openedAt: number;
  readonly lastOutputAt: number | undefined;
}

/** A frame and the hash of that same frame, read in one call so the two cannot disagree. */
export interface ScreenText {
  readonly frame: string;
  readonly hash: ScreenHash;
}

/**
 * The seat has no screen: it never had one, or it was closed when the seat settled. The server maps
 * this to `UNKNOWN_SEAT` (docs/agent-integration.md, error codes).
 */
export interface NoScreen {
  readonly kind: "noScreen";
  readonly seat: SeatName;
}

/** What a caller already holds, and how long it will wait for something else. */
export interface WaitOptions {
  /** The hash the caller has. `undefined` asks for the current hash and returns at once. */
  readonly sinceHash: ScreenHash | undefined;
  readonly timeoutMs: number;
}

export type WaitFailure =
  /** The deadline passed. Carries the hash as it stood then, which the caller may still use. */
  | { readonly kind: "timedOut"; readonly hash: ScreenHash }
  | { readonly kind: "noScreen"; readonly seat: SeatName };

/** One step of what rebuilds a screen: output to feed, or a resize, in the order they happened. */
export type ScreenReplayStep =
  | { readonly kind: "output"; readonly bytes: Uint8Array }
  | { readonly kind: "resize"; readonly size: GridSize };

/** What rebuilds a screen: the size it opens at, then each step in order (docs/architecture.md section 5). */
export interface ScreenReplay {
  readonly size: GridSize;
  readonly steps: readonly ScreenReplayStep[];
  /**
   * Older output was dropped before the first step, so the screen it builds can differ from the terminal's.
   * Absent means the replay is whole. The screen built from a truncated one is marked incomplete
   * (`ScreenService.markTruncated`) until a whole replay rebuilds it.
   */
  readonly isTruncated?: boolean;
}

/** One cursor of a checkpoint, in the canonical grid: where it stands, whether the next character wraps first, and its pen. */
export interface ScreenCheckpointCursor {
  readonly col: number;
  readonly row: number;
  /** The last column was just written with autowrap on, so the next printed character goes to the next row. */
  readonly isWrapPending: boolean;
  readonly pen: CellStyle;
}

/** The primary screen under an alternate one: what leaving the alternate screen returns to. */
export interface ScreenCheckpointPrimary {
  readonly cursor: ScreenCheckpointCursor;
  readonly cells: readonly SnapshotRow[];
}

/**
 * What a redraw needs beyond the visible cells, the modes and the input modes: the state the program's
 * next bytes act on that no cell shows. A checkpoint is correct when a screen built from it and then fed
 * what follows matches the screen that kept parsing.
 */
export interface ScreenCheckpointState {
  /**
   * False when the next bytes would act on state no redraw can say: the parser is inside a string it has
   * already acted on or one too long to keep, a character set other than ASCII is selected, or the tab
   * stops are not the defaults. No checkpoint is drawn then, and the holder keeps the raw replay.
   */
  readonly isRedrawable: boolean;
  /** Autowrap (DECAWM). */
  readonly isAutowrap: boolean;
  /** Origin mode (DECOM): cursor addresses count from the scroll region's first row. */
  readonly isOriginMode: boolean;
  /** Insert mode (IRM). */
  readonly isInsertMode: boolean;
  /** The scroll region (DECSTBM) as zero-based rows: the first and one past the last. */
  readonly scrollRegion: { readonly top: number; readonly bottom: number };
  /** The active cursor, whose column is the last one, not past it, while a wrap is pending. */
  readonly cursor: ScreenCheckpointCursor;
  /** The cursor DECRC restores. */
  readonly savedCursor: ScreenCheckpointCursor;
  /**
   * The bytes the parser has taken in part, from their first: the rest of a UTF-8 character, an escape,
   * CSI or OSC sequence. The redraw is followed by them, so the output after the checkpoint finishes what
   * the parser began. Empty between sequences.
   */
  readonly pending: Uint8Array;
  /**
   * The newest complete rows of the primary screen's scrollback, oldest first, whichever screen is active and
   * not counting the visible rows. At most 10,000 rows, stopping once they alone reach the 128 KiB a capture
   * returns, so a screen rebuilt from them reads as truncated exactly when this one does.
   */
  readonly history: readonly string[];
  /** The primary screen while the alternate one is active, or undefined. */
  readonly primary: ScreenCheckpointPrimary | undefined;
}

/** A raw attach needs the current display and pen, not a replayable parser checkpoint. */
export interface RawPaintState {
  readonly size: GridSize;
  readonly isAlternateScreen: boolean;
  readonly pen: CellStyle;
}

/** Bytes that redraw a screen as it stands, at its size, and the revision it stood at. */
export interface ScreenDrawing {
  readonly screen: Uint8Array;
  readonly size: GridSize;
  readonly revision: number;
}

/** The canonical screen a paint is computed from: the text, its cells, the grid, cursor and modes. */
export interface CanonicalScreen {
  /** Canonical input-mode setters; older snapshot fixtures may carry only `modes`. */
  readonly inputModes?: string;
  readonly frame: string;
  /** One row per grid row, one cell per grid column, for the viewport paint (`screen/Snapshot.kt`). */
  readonly cells: readonly SnapshotRow[];
  readonly grid: GridSize;
  readonly cursor: CursorPosition;
  readonly modes: TerminalModes;
}

/**
 * How one grid cell names its color: the terminal default, a palette index, or packed RGB.
 * Default paints as SGR 39/49/59 rather than as any concrete value (`screen/Snapshot.kt:39-44`).
 */
export type CellColorKind = 0 | 1 | 2;

/**
 * Every attribute of one cell that changes how it must be painted (`screen/Snapshot.kt:66-86`).
 * `fg`/`bg` hold a palette index or packed RGB, and -1 when their kind is default, which is
 * xterm's own "no colour" sentinel. `isOverline` comes from the native engine's attrs bit 8, which
 * carries the vendored rio-vt's one seatd patch, `StyleFlags::OVERLINE` (`1 << 13` there,
 * `packages/screen-engine/native/vendor/rio-vt/PATCHES.md`), and the paint emits SGR 53 for it. The
 * raw mode words the legacy carried are not kept: the digest is over the paint bytes, so only
 * painted differences move it.
 */
export interface CellStyle {
  readonly fgKind: CellColorKind;
  readonly bgKind: CellColorKind;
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
  readonly underlineColorKind: CellColorKind;
  readonly underlineColor: number;
  /** True when nothing above differs from the untouched default, behind the trailing-blank trim. */
  readonly isDefault: boolean;
}

/** The style of a cell nothing has ever touched. -1 is xterm's "no colour" sentinel. */
export const DEFAULT_CELL_STYLE: CellStyle = {
  fgKind: 0,
  bgKind: 0,
  fg: -1,
  bg: -1,
  isBold: false,
  isDim: false,
  isItalic: false,
  isUnderline: false,
  isBlink: false,
  isInverse: false,
  isInvisible: false,
  isStrikethrough: false,
  isOverline: false,
  underlineStyle: 0,
  underlineColorKind: 0,
  underlineColor: -1,
  isDefault: true,
};

/**
 * One cell (`screen/Snapshot.kt:121-124`). `width` is the load-bearing field: 2 for the leader
 * of a double-width character, 0 for its continuation, which owns no glyph, and 1 otherwise,
 * including a never-written blank, whose `chars` is also empty.
 */
export interface SnapshotCell {
  readonly chars: string;
  readonly width: 0 | 1 | 2;
  readonly style: CellStyle;
}

export type SnapshotRow = readonly SnapshotCell[];

/** Where in the canonical grid one client's completed paint sits (`screen/Viewport.kt:70-75`). */
export interface ViewportOrigin {
  readonly col: number;
  readonly row: number;
}

/**
 * One complete viewport paint and the digest of the bytes that produced it. The digest moves on
 * anything this client could see, including its crop origin, and not on canonical changes outside
 * the crop (`screen/Viewport.kt:76-84`).
 */
export interface ViewportPaint {
  readonly bytes: string;
  readonly digest: ScreenHash;
  /** Desired focus state; streaming projects it only on this viewer's first paint or a change. */
  readonly isFocusReporting: boolean;
  readonly viewportInput: ViewportOrigin & { readonly mouseEncoding: "legacy" | "utf8" | "sgr" };
}

/** Internal paints are complete by default; stream delivery explicitly selects the caller's capability. */
export interface ScreenPaintOptions {
  readonly shouldRestoreInputModes: boolean;
}
