import type { SeatdClient } from "@seatd/client/seatd-client";
import { managed } from "@seatd/client/seatd-client";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { unwrap } from "./_harness.ts";

const launchKey = "managed-fresh";
const DEADLINE = 30_000;
const STEP = 25;
type Ready = ManagedLaunch & Required<Pick<ManagedLaunch, "source" | "episode" | "child" | "generation">>;
async function ready(host: SeatdClient, key = launchKey): Promise<Ready> {
  const until = Date.now() + DEADLINE;
  let last = "unknown";
  do {
    const receipt = unwrap(await managed(host, { op: "inspect", launchKey: key }));
    const { source, episode, child, generation, status } = receipt;
    if (
      status === "ready" &&
      source !== undefined &&
      episode !== undefined &&
      child !== undefined &&
      generation !== undefined
    ) {
      return { ...receipt, source, episode, child, generation };
    }
    last = status;
    if (status === "exited" || status === "failed") {
      throw new Error(`launcher ended early: ${receipt.reason ?? status}`);
    }
    await Bun.sleep(STEP);
  } while (Date.now() < until);
  throw new Error(`launcher never became ready: ${last}`);
}
async function settle(host: SeatdClient, episode: string, key = launchKey): Promise<void> {
  const until = Date.now() + DEADLINE;
  do {
    const row = unwrap(await managed(host, { op: "retire", launchKey: key, episode }));
    if (row.status === "settled") {
      return;
    }
    await Bun.sleep(STEP);
  } while (Date.now() < until);
  throw new Error("managed retirement never settled");
}
async function applied(host: SeatdClient): Promise<string> {
  const until = Date.now() + DEADLINE;
  do {
    const { receipt } = unwrap(await managed(host, { op: "lookup", launchKey, id: "brief" }));
    if (receipt !== null && receipt.outcome !== "accepted" && receipt.outcome !== "uncertain") {
      return receipt.outcome;
    }
    await Bun.sleep(STEP);
  } while (Date.now() < until);
  throw new Error("input never applied");
}

export { applied, DEADLINE, launchKey, type Ready, ready, settle };
