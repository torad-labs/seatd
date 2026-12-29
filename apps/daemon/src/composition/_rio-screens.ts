import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import { createScreenService, type ScreenService } from "#features/screen/screen.service.ts";

/** The daemon's screens over the real screen library, heard and answered by nobody. */
export function createScreens(): ScreenService {
  return createScreenService({
    engines: createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined }),
    events: { output: (): void => undefined, hashChanged: (): void => undefined },
    replies: { send: (): void => undefined },
    clock: createManualClock(),
    logger: createMemoryLogger(),
  });
}
