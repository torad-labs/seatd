/*
 * A macOS application is a folder whose Info.plist names the program in it. Started by that program it is the
 * launcher's own child, with the arguments, the environment and the exit any program has. `open` would start it
 * somewhere else and say nothing of its end.
 */

const BUNDLE = /^(?<folder>.+\.app)\/?$/u;

/** The command that starts `argv`: the program inside when it names an application's folder, or else as it is. */
function bundleCommand(argv: readonly string[]): readonly string[] {
  const [command = "", ...args] = argv;
  const folder = BUNDLE.exec(command)?.groups?.folder;
  const reader = Bun.which("plutil", Object.fromEntries([["PATH", "/usr/bin"]]));
  // Only macOS has such folders, and what reads them.
  if (folder === undefined || reader === null) {
    return argv;
  }
  const plist = `${folder}/Contents/Info.plist`;
  const read = Bun.spawnSync([reader, "-extract", "CFBundleExecutable", "raw", "-o", "-", plist], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const name = read.stdout.toString().trim();
  if (!read.success || name === "" || name.includes("/")) {
    return argv;
  }
  return [`${folder}/Contents/MacOS/${name}`, ...args];
}

export { bundleCommand };
