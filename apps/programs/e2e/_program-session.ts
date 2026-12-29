import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "../../daemon/e2e/_plain-daemon.ts";
import { identityOf, stopSameProcess } from "../../daemon/e2e/_real-holder.ts";
import type { Lifetime } from "../src/run/lifetime.types.ts";
import type { Cut, History, Receipt } from "../src/run/reactions.policy.ts";
import { ENV } from "./_native-binding-cli.ts";

const CLI = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));
const SETTINGS: Readonly<Record<string, string>> = {
  ...ENV,
  [SEATD_VARIABLE.roles.current]: "operator",
  [SEATD_VARIABLE.terminalHolder.current]: "on",
};
const LIMIT_MS = 120_000;
const WAIT_TIMEOUT_MS = 45_000;
const POLL_MS = 25;

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

function cli(place: PlainPlace, ...args: string[]): Promise<unknown> {
  return invoke(place, {}, args);
}

async function invoke(
  place: PlainPlace,
  credentials: Record<string, string>,
  args: string[],
): Promise<unknown> {
  const child = Bun.spawn([process.execPath, CLI, "--root", place.root, "--json", ...args], {
    cwd: place.home,
    env: Object.fromEntries([...Object.entries(credentials), ["HOME", place.home], ["PATH", Bun.env.PATH]]),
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

function receiptsOf({ entries }: History): Receipt[] {
  return entries.flatMap(({ input }) => {
    if (input.kind === "receipt") {
      return [input.receipt];
    }
    return [];
  });
}

/** Probes until there is a result. A state that lasts only a moment needs a shorter step. */
async function waitUntil<T>(
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  { pollMs = POLL_MS, timeoutMs = WAIT_TIMEOUT_MS }: { pollMs?: number; timeoutMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result !== undefined) {
      return result;
    }
    await Bun.sleep(pollMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function waitSettledEndpoint(
  daemon: PlainDaemon,
  runId: string,
  timeoutMs = WAIT_TIMEOUT_MS,
): Promise<Snapshot> {
  return waitUntil(
    `${runId} settled`,
    async () => {
      const snap = await snapshot(daemon, runId);
      if (
        snap.endpoint.settled === true &&
        snap.endpoint.isRetiring !== true &&
        snap.cut.phase === "closed" &&
        snap.cut.cleanup !== "pending" &&
        snap.cut.disposition !== "settling"
      ) {
        return snap;
      }
    },
    { timeoutMs },
  );
}

/** The state a run ends in: closed and cleaned up, or faulted. */
function finished(daemon: PlainDaemon, runId: string): Promise<Snapshot> {
  return waitUntil(`${runId} finished`, async () => {
    const snap = await snapshot(daemon, runId);
    const { cut, endpoint } = snap;
    if (endpoint.fault !== undefined || (cut.phase === "closed" && cut.cleanup !== "pending")) {
      return snap;
    }
  });
}

/** `more`: variables for the daemon beside the usual ones, as another launcher. */
async function isolated(
  resources: AsyncDisposableStack,
  more: Readonly<Record<string, string>> = {},
): Promise<{ daemon: PlainDaemon; restart(how?: "kill" | "stop"): Promise<PlainDaemon> }> {
  const settings = { ...SETTINGS, ...more };
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  let daemon = await bootPlainDaemon(place, settings);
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
    /** `stop` ends the daemon as its service manager does, with a SIGTERM it may act on. */
    async restart(how: "kill" | "stop" = "kill"): Promise<PlainDaemon> {
      if (how === "stop") {
        await daemon.close();
      } else {
        await daemon.kill();
      }
      daemon = await bootPlainDaemon(place, settings);
      return daemon;
    },
  };
}

export type { Snapshot };
export {
  CLI,
  cli,
  finished,
  invoke,
  isolated,
  LIMIT_MS,
  receiptsOf,
  snapshot,
  waitSettledEndpoint,
  waitUntil,
};
