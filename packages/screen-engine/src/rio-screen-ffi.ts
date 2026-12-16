import { dlopen, type Pointer, ptr } from "bun:ffi";
import type { ScreenLibraryLookup } from "./rio-screen.types.ts";
import { loadFailure, placeOf } from "./rio-screen-library.ts";

// The C symbol names of the native ABI. They are values here because they are not names of ours.
const SD_NEW = "sd_new";
const SD_FREE = "sd_free";
const SD_FEED = "sd_feed";
const SD_FEED_NO_DAMAGE = "sd_feed_nodamage";
const SD_HASH = "sd_hash";
const SD_FRAME = "sd_frame";
const SD_CAPTURE = "sd_capture";
const SD_CELLS = "sd_cells";
const SD_PEN = "sd_pen";
const SD_TAKE_REPLIES = "sd_take_replies";
const SD_RESIZE = "sd_resize";
const SD_CURSOR = "sd_cursor";
const SD_MODE = "sd_mode";
const SD_INPUT_MODES = "sd_input_modes";
const SD_CHECKPOINT = "sd_checkpoint";
const SD_SYNC_DEADLINE_MS = "sd_sync_deadline_ms";
const SD_TICK = "sd_tick";

const SYMBOLS = {
  [SD_NEW]: { args: ["u32", "u32", "u32"], returns: "ptr" },
  [SD_FREE]: { args: ["ptr"], returns: "void" },
  [SD_FEED]: { args: ["ptr", "ptr", "u64"], returns: "u32" },
  [SD_FEED_NO_DAMAGE]: { args: ["ptr", "ptr", "u64"], returns: "u32" },
  [SD_HASH]: { args: ["ptr"], returns: "u64" },
  [SD_FRAME]: { args: ["ptr", "ptr", "u64"], returns: "u64" },
  [SD_CAPTURE]: { args: ["ptr", "u32", "ptr", "u64"], returns: "u64" },
  [SD_CELLS]: { args: ["ptr", "ptr", "u64"], returns: "u64" },
  [SD_PEN]: { args: ["ptr", "ptr", "u64"], returns: "u64" },
  [SD_TAKE_REPLIES]: { args: ["ptr", "ptr", "u64"], returns: "u64" },
  [SD_RESIZE]: { args: ["ptr", "u32", "u32"], returns: "u32" },
  [SD_CURSOR]: { args: ["ptr"], returns: "u32" },
  [SD_MODE]: { args: ["ptr"], returns: "u32" },
  [SD_INPUT_MODES]: { args: ["ptr", "ptr", "u64"], returns: "u64" },
  [SD_CHECKPOINT]: { args: ["ptr", "ptr", "u64"], returns: "u64" },
  [SD_SYNC_DEADLINE_MS]: { args: ["ptr"], returns: "i32" },
  [SD_TICK]: { args: ["ptr"], returns: "u32" },
} as const;

// Error sentinels returned by the native library if a call panics or a screen is poisoned.
const NATIVE_ERROR_U32 = 0xff_ff_ff_ff;
const NATIVE_ERROR_I32 = -2_147_483_648;
const NATIVE_ERROR_U64 = 0xff_ff_ff_ff_ff_ff_ff_ffn;

class NativeScreenPanicError extends Error {}

const readNativeLength = (raw: number | bigint, operation: string): number => {
  if (raw === NATIVE_ERROR_U64) {
    throw new NativeScreenPanicError(`the screen engine panicked during ${operation}`);
  }
  const length = Number(raw);
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new Error(`the screen engine returned an invalid length during ${operation}`);
  }
  return length;
};

const readNativeU32 = (raw: number, message: string): number => {
  if (raw === NATIVE_ERROR_U32) {
    throw new NativeScreenPanicError(message);
  }
  return raw;
};

const readNativeHash = (raw: number | bigint): number => {
  if (raw === NATIVE_ERROR_U64) {
    throw new NativeScreenPanicError("the screen engine panicked during hash");
  }
  return Number(raw);
};

const readNativeDeadline = (ms: number): number => {
  if (ms === NATIVE_ERROR_I32) {
    throw new NativeScreenPanicError("the screen engine panicked during syncDeadlineMs");
  }
  return ms;
};

interface NativeScreenApi {
  create(options: {
    readonly cols: number;
    readonly rows: number;
    readonly scrollback: number;
  }): Pointer | bigint | null;
  free(screen: Pointer): void;
  feed(screen: Pointer, bytes: Uint8Array): number;
  feedNoDamage(screen: Pointer, bytes: Uint8Array): void;
  hash(screen: Pointer): number;
  frame(screen: Pointer, buffer: Uint8Array): number;
  capture(screen: Pointer, options: { readonly lines: number; readonly buffer: Uint8Array }): number;
  cells(screen: Pointer, buffer: Uint8Array): number;
  pen(screen: Pointer, buffer: Uint8Array): number;
  takeReplies(screen: Pointer, buffer: Uint8Array): number;
  resize(screen: Pointer, size: { readonly cols: number; readonly rows: number }): void;
  cursor(screen: Pointer): number;
  mode(screen: Pointer): number;
  inputModes(screen: Pointer, buffer: Uint8Array): number;
  checkpoint(screen: Pointer, buffer: Uint8Array): number;
  syncDeadlineMs(screen: Pointer): number;
  tick(screen: Pointer): number;
}

interface OpenedLibrary {
  readonly path: string;
  readonly api: NativeScreenApi;
}

const loadApi = (path: string): NativeScreenApi => {
  const { symbols } = dlopen(path, SYMBOLS);
  return {
    create: (options: {
      readonly cols: number;
      readonly rows: number;
      readonly scrollback: number;
    }): Pointer | bigint | null => symbols.sd_new(options.cols, options.rows, options.scrollback),
    free: (screen: Pointer): void => symbols.sd_free(screen),
    feed: (screen: Pointer, bytes: Uint8Array): number =>
      readNativeU32(
        symbols.sd_feed(screen, ptr(bytes), bytes.length),
        "the screen engine panicked while parsing output",
      ),
    feedNoDamage: (screen: Pointer, bytes: Uint8Array): void => {
      readNativeU32(
        symbols.sd_feed_nodamage(screen, ptr(bytes), bytes.length),
        "the screen engine panicked while parsing output",
      );
    },
    hash: (screen: Pointer): number => readNativeHash(symbols.sd_hash(screen)),
    frame: (screen: Pointer, buffer: Uint8Array): number =>
      readNativeLength(symbols.sd_frame(screen, ptr(buffer), buffer.length), "frame"),
    capture: (screen: Pointer, options: { readonly lines: number; readonly buffer: Uint8Array }): number =>
      readNativeLength(
        symbols.sd_capture(screen, options.lines, ptr(options.buffer), options.buffer.length),
        "capture",
      ),
    cells: (screen: Pointer, buffer: Uint8Array): number =>
      readNativeLength(symbols.sd_cells(screen, ptr(buffer), buffer.length), "cells"),
    pen: (screen: Pointer, buffer: Uint8Array): number =>
      readNativeLength(symbols.sd_pen(screen, ptr(buffer), buffer.length), "pen"),
    takeReplies: (screen: Pointer, buffer: Uint8Array): number =>
      readNativeLength(symbols.sd_take_replies(screen, ptr(buffer), buffer.length), "takeReplies"),
    resize: (screen: Pointer, size: { readonly cols: number; readonly rows: number }): void => {
      readNativeU32(
        symbols.sd_resize(screen, size.cols, size.rows),
        "the screen engine panicked during resize",
      );
    },
    cursor: (screen: Pointer): number =>
      readNativeU32(symbols.sd_cursor(screen), "the screen engine panicked during cursor"),
    mode: (screen: Pointer): number =>
      readNativeU32(symbols.sd_mode(screen), "the screen engine panicked during mode"),
    inputModes: (screen: Pointer, buffer: Uint8Array): number =>
      readNativeLength(symbols.sd_input_modes(screen, ptr(buffer), buffer.length), "inputModes"),
    checkpoint: (screen: Pointer, buffer: Uint8Array): number =>
      readNativeLength(symbols.sd_checkpoint(screen, ptr(buffer), buffer.length), "checkpoint"),
    syncDeadlineMs: (screen: Pointer): number => readNativeDeadline(symbols.sd_sync_deadline_ms(screen)),
    tick: (screen: Pointer): number =>
      readNativeU32(symbols.sd_tick(screen), "the screen engine panicked while flushing output"),
  };
};

// One dlopen per resolved path for the process lifetime; absent and empty configured paths never share an entry.
const openedLibraries = new Map<string, OpenedLibrary>();

const openLibrary = (lookup: ScreenLibraryLookup): OpenedLibrary => {
  const place = placeOf(lookup);
  const known = openedLibraries.get(place.path);
  if (known !== undefined) {
    return known;
  }
  try {
    const opened: OpenedLibrary = { path: place.path, api: loadApi(place.path) };
    openedLibraries.set(place.path, opened);
    return opened;
  } catch (cause) {
    throw loadFailure(place, cause);
  }
};

export type { NativeScreenApi, OpenedLibrary };
export { NativeScreenPanicError, openLibrary };
