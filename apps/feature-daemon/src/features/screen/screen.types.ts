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

/** A frame and the hash of that same frame, read in one call so the two cannot disagree. */
export interface ScreenText {
  readonly frame: string;
  readonly hash: ScreenHash;
}

/**
 * The seat has no screen: it never had one, or it was closed when the seat settled. The server maps
 * this to `UNKNOWN_SEAT` (09-wire-protocol.md, error codes).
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

/** What rebuilds a screen: the size it opens at, then each step in order (20-terminal-holder.md section 5). */
export interface ScreenReplay {
  readonly size: GridSize;
  readonly steps: readonly ScreenReplayStep[];
}

/** Bytes that redraw a screen as it stands, at its size, and the revision it stood at. */
export interface ScreenDrawing {
  readonly screen: Uint8Array;
  readonly size: GridSize;
  /** The active SGR pen after the drawing's cursor, from the native terminal state rather than replay. */
  readonly pen: CellStyle;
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
