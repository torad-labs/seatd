import { describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { withDaemon } from "./daemon-connection.adapter.ts";
import type { Limit } from "./endpoint-wait.adapter.ts";
import type { HeldTool } from "./lifetime.types.ts";

/** `gone`: the daemon proves the tool ended. `alive`: it reports the tool running. `unknown`: it can say neither. */
type HeldState = "gone" | "alive" | "unknown";

interface HeldToolState extends HeldTool {
  readonly state: HeldState;
  /** Why the state is not known, when the daemon could not be asked. */
  readonly detail?: string;
}

async function stateOf(client: SeatdClient, tool: HeldTool): Promise<HeldToolState> {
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
    return { ...tool, state: "gone" };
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
      async (client) => await Promise.all(tools.map(async (tool) => await stateOf(client, tool))),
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
export { heldToolStates };
