import type { ScreenVerdict } from "#kernel/screen-verdict.ts";

/** Domain observation of one frame; the verb boundary owns its wire representation. */
export interface ScreenStateReading {
  readonly state: ScreenVerdict;
}
