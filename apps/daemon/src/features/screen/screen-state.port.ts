import type { ScreenVerdict } from "#kernel/screen-verdict.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** Composition resolves a provider or the current launch to the same live catalog. No UI grammar here. */
export interface ScreenStateClassifier {
  classify(frame: string, source: { readonly provider: string } | { readonly seat: SeatName }): ScreenVerdict;
}
