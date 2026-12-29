import type { Look, Looks } from "./look.policy.ts";

/** A look with no color, Unicode glyphs and no width, so a test reads what a view says and not how it is drawn. */
export const PLAIN_LOOK: Look = Object.freeze({
  isColor: false,
  isAscii: false,
  width: undefined,
  isLive: false,
});

export const PLAIN_LOOKS: Looks = Object.freeze({ out: PLAIN_LOOK, err: PLAIN_LOOK });
