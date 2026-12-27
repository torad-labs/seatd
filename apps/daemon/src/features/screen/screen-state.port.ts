import type { SeatName } from "#kernel/seat-name.ts";
import type { ScreenStateReading } from "./screen-state.types.ts";

/** Composition resolves a provider or the current launch to the same live catalog. No UI grammar here. */
export interface ScreenStateClassifier {
  classify(
    frame: string,
    source: { readonly provider: string } | { readonly seat: SeatName },
  ): ScreenStateReading;
}
