// How seatd-window is built, the macOS program that shows a program's windows to the pipe, from its one Swift file. It uses
// only the system's own frameworks and the compiler Apple's command line tools bring, so it fetches nothing. A source
// run of seatd-pipe looks for it where this puts it; scripts/build.ts puts one beside the programs it builds.
const RECORDER_NAME = "seatd-window";
const NATIVE_DIR = Bun.fileURLToPath(new URL("../apps/pipe/native/", import.meta.url));
/** The first macOS seatd runs on. */
const OLDEST_MACOS = "13.0";

type MacArch = "arm64" | "x86_64";

const hostArch = (): MacArch => {
  if (process.arch === "x64") {
    return "x86_64";
  }
  return "arm64";
};

const run = async (command: string[]): Promise<boolean> =>
  (await Bun.spawn(command, { stdout: "inherit", stderr: "inherit" }).exited) === 0;

/** Compiles the recorder into `folder`, where a running one keeps the file it has open. */
async function buildWindowRecorder(folder: string, arch: MacArch): Promise<boolean> {
  const stage = `${folder}/.window-${crypto.randomUUID()}`;
  try {
    return (
      (await run(["mkdir", "-p", stage])) &&
      (await run([
        ...["xcrun", "swiftc", "-O", "-swift-version", "5", "-target", `${arch}-apple-macos${OLDEST_MACOS}`],
        ...["-o", `${stage}/${RECORDER_NAME}`, `${NATIVE_DIR}${RECORDER_NAME}.swift`],
      ])) &&
      (await run(["mv", "-f", `${stage}/${RECORDER_NAME}`, folder]))
    );
  } finally {
    await run(["rm", "-rf", stage]);
  }
}

export { buildWindowRecorder, hostArch, type MacArch, NATIVE_DIR, RECORDER_NAME };
