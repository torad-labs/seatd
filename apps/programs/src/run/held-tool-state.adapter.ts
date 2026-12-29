import { describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { withDaemon } from "./daemon-connection.adapter.ts";
import type { Limit } from "./endpoint-wait.adapter.ts";
import type { HeldTool } from "./lifetime.types.ts";

/** `gone`: the daemon proves the tool ended. `alive`: it reports the tool running. `unknown`: it can say neither. */
type HeldState = "gone" | "alive" | "unknown";

interface HeldToolState extends HeldTool {
  readonly state: HeldState;
  /** Why the state is not known: the daemon could not be asked, or it lost sight of the tool's run. */
  readonly detail?: string;
}

/**
 * The ends the daemon saw happen. `faultTruncated` and `daemonShutdown` are stamps on a run it lost
 * sight of when it stopped or crashed, and the tool's processes may have outlived it.
 */
const SEEN_ENDS: ReadonlySet<string> = new Set(["natural", "signaled", "killed", "spawnFailed"]);

/** What the daemon behind `client` can say of `tool`. */
async function heldToolState(client: SeatdClient, tool: HeldTool): Promise<HeldToolState> {
  const { seat, episode } = tool;
  if (seat === undefined) {
    return { ...tool, state: "gone" };
  }
  const result = await client.result({ seat, episode });
  if (!result.ok) {
    return { ...tool, state: "unknown", detail: describeFailure(result.error) };
  }
  if (result.value.state === "running") {
    return { ...tool, state: "alive" };
  }
  // Only the exact run of the seat proves an end: an absent seat or a later occupant of the name does not.
  if (result.value.state === "exited" && episode !== undefined && result.value.episode === episode) {
    const reason = result.value.end?.reason;
    if (reason !== undefined && SEEN_ENDS.has(reason)) {
      return { ...tool, state: "gone" };
    }
    const lost = `seatd lost sight of this run (${reason ?? "no end recorded"}); its processes may still be running`;
    return { ...tool, state: "unknown", detail: lost };
  }
  return { ...tool, state: "unknown" };
}

/**
 * What the daemon can say of each tool a failed cleanup left. A tool that never got a seat runs
 * nowhere. When the daemon cannot be reached, a seated tool's state is not known.
 */
async function heldToolStates(
  root: string,
  tools: readonly HeldTool[],
  limit: Limit,
): Promise<readonly HeldToolState[]> {
  if (!tools.some((tool) => tool.seat !== undefined)) {
    return tools.map((tool): HeldToolState => ({ ...tool, state: "gone" }));
  }
  try {
    return await withDaemon(
      root,
      async (client) => await Promise.all(tools.map(async (tool) => await heldToolState(client, tool))),
      limit,
    );
  } catch (error) {
    limit.signal.throwIfAborted();
    return tools.map((tool): HeldToolState => {
      if (tool.seat === undefined) {
        return { ...tool, state: "gone" };
      }
      return { ...tool, state: "unknown", detail: String(error) };
    });
  }
}

export type { HeldState, HeldToolState };
export { heldToolState, heldToolStates };
