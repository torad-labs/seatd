import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import { classifyScreen } from "#features/harnesses/screen-state.policy.ts";
import type { ScreenStateClassifier } from "#features/screen/screen-state.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** Look up rules on every observation: SIGHUP reaches supplied and live frames together. */
export function createScreenStateClassifier(deps: {
  readonly harnesses: HarnessCatalog;
  harnessOf(seat: SeatName): HarnessProfile | undefined;
}): ScreenStateClassifier {
  return {
    classify: (
      frame: string,
      source: Parameters<ScreenStateClassifier["classify"]>[1],
    ): ReturnType<ScreenStateClassifier["classify"]> => {
      let profile: HarnessProfile | undefined;
      if ("provider" in source) {
        profile = deps.harnesses.profileOf(source.provider);
      } else {
        profile = deps.harnessOf(source.seat);
      }
      return { state: classifyScreen(frame, profile?.screenState) };
    },
  };
}
