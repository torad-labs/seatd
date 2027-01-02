// Builds seatd-window for source runs of seatd-pipe, which look for it where this puts it (window-recorder.ts).
import { buildWindowRecorder, hostArch, NATIVE_DIR } from "./window-recorder.ts";

const main = async (): Promise<0 | 1 | 2> => {
  if (process.platform !== "darwin") {
    console.error("build-window: seatd-window is for macOS, and only a Mac builds it");
    return 2;
  }
  if (await buildWindowRecorder(`${NATIVE_DIR}target`, hostArch())) {
    return 0;
  }
  return 1;
};

process.exitCode = await main();
