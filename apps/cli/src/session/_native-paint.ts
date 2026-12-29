import type { ViewportPaint } from "../../../daemon/src/features/screen/screen.types.ts";
import type { ScreenEngine } from "../../../daemon/src/features/screen/screen-engine-factory.port.ts";
import { paintViewport } from "../../../daemon/src/features/screen/viewport.policy.ts";
import type { GridSize } from "../../../daemon/src/kernel/grid-size.ts";

/** A native screen of `grid` painted through a crop of `view`, by the generator the daemon paints an attach with. */
export function paintOf(
  source: ScreenEngine,
  sizes: { readonly grid: GridSize; readonly view: GridSize },
): ViewportPaint {
  return paintViewport(
    {
      grid: sizes.grid,
      cells: source.cells(),
      cursor: source.cursor(),
      modes: source.modes(),
      inputModes: source.inputModes(),
    },
    sizes.view,
    { shouldRestoreInputModes: true },
  );
}
