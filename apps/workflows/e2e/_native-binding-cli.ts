import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";

const CLI = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));
const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PEER = Bun.fileURLToPath(new URL("./_native-binding-peer.ts", import.meta.url));
const LIMIT_MS = 60_000;
const ENV: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: PIPE,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};

async function invoke(place: { root: string; home: string }, ...args: string[]): Promise<void> {
  const child = Bun.spawn([process.execPath, CLI, ...args, "--root", place.root], {
    env: Object.fromEntries([
      ["HOME", place.home],
      ["PATH", process.env.PATH],
      [SEATD_VARIABLE.root.current, place.root],
    ]),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`Program CLI exited ${code}: ${err} ${out}`);
  }
}

export { ENV, invoke, LIMIT_MS, PEER };
