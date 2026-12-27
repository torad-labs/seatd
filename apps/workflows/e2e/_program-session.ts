import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import { identityOf, stopSameProcess } from "../../feature-daemon/e2e/_real-holder.ts";
import type { Lifetime } from "../src/run/lifetime.types.ts";
import type { Cut, History } from "../src/run/reactions.policy.ts";

const CLI = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));
const SETTINGS: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: Bun.fileURLToPath(
    new URL("../../pipe/src/main.ts", import.meta.url),
  ),
  [SEATD_VARIABLE.allowUncapped.current]: "1",
  [SEATD_VARIABLE.roles.current]: "operator",
  [SEATD_VARIABLE.terminalHolder.current]: "on",
};
const LIMIT_MS = 120_000;

async function cli(place: PlainPlace, ...args: string[]): Promise<unknown> {
  return invoke(place, {}, args);
}

async function invoke(place: PlainPlace, credentials: Record<string,string>, args: string[]): Promise<unknown> {
  const child = Bun.spawn([process.execPath, CLI, "--root", place.root, "--json", ...args], {
    cwd: place.home,
    env: Object.fromEntries([
      ...Object.entries(credentials),
      ["HOME", place.home],
      ["PATH", Bun.env.PATH],
    ]),
    stdin: "ignore",
    stderr: "pipe",
    stdout: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`${args[0]}: ${err}${out}`);
  }
  return JSON.parse(out);
}

async function snapshot(
  daemon: PlainDaemon,
  id: string,
): Promise<{ history: History; cut: Cut; endpoint: Lifetime }> {
  return JSON.parse(JSON.stringify(await daemon.host.programs.show({ id })));
}

async function isolated(
  resources: AsyncDisposableStack,
): Promise<{ daemon: PlainDaemon; restart(): Promise<PlainDaemon> }> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  let daemon = await bootPlainDaemon(place, SETTINGS);
  const pid = (await daemon.logLines()).find(
    (line) => line.message === "connected to the terminal holder",
  )?.pid;
  const identity = pid && identityOf(pid);
  if (pid && identity) {
    resources.defer(() => stopSameProcess(pid, identity));
  }
  resources.defer(() => daemon.close());
  if (!identity) {
    throw new Error("Missing internal holder identity");
  }
  return {
    daemon,
    async restart(): Promise<PlainDaemon> {
      await daemon.kill();
      daemon = await bootPlainDaemon(place, SETTINGS);
      return daemon;
    },
  };
}

export { cli, invoke, isolated, LIMIT_MS, snapshot };
