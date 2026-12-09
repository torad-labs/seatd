import { findScreenLibrary } from "@seatd/screen-engine";
import { screenLibraryLookupOf } from "@seatd/screen-engine/rio-screen-library";

/*
 * Whether this build's screen library opens here, as `seatd version --json` reports it. A compiled build opens the
 * library beside its own executable, as its daemon does at start, so a build run from an unpacked release (the trial
 * `seatd upgrade` makes before it replaces anything) opens the library unpacked with it. A configured path is not
 * used: what is asked is whether the library this build ships loads with it.
 */

/** The library's place and that it opened, or the place looked and dlopen's reason it did not. */
type ScreenLibraryState =
  | { readonly loads: true; readonly path: string }
  | { readonly loads: false; readonly reason: string };

function screenLibraryState(): ScreenLibraryState {
  try {
    return { loads: true, path: findScreenLibrary(screenLibraryLookupOf(undefined)) };
  } catch (error: unknown) {
    if (error instanceof Error) {
      return { loads: false, reason: error.message };
    }
    return { loads: false, reason: String(error) };
  }
}

export type { ScreenLibraryState };
export { screenLibraryState };
