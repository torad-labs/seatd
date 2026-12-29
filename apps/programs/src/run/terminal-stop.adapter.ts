import type { SeatdClient } from "@seatd/client/seatd-client";
import { KILL_EPISODE_VERB } from "@seatd/protocol/verb-kill-episode";
import type { TerminalLive } from "./lifetime.types.ts";
import { digest } from "./values.policy.ts";

export async function stopTerminal(client: SeatdClient, live: TerminalLive): Promise<boolean> {
  const killed = await client.call("killEpisode", {
    args: { episodeId: live.episode },
    read: KILL_EPISODE_VERB.readResult,
  });
  if (!killed.ok) {
    throw new Error(`Terminal kill failed for ${live.seat}: ${killed.error.reason}`);
  }
  if (killed.value.isKilled) {
    return true;
  }

  // Session scopes cannot acknowledge killEpisode. Check the episode, then fence
  // the ordinary holder stop by the launch label so it cannot follow a seat name.
  const current = await client.result({ seat: live.seat });
  if (!current.ok) {
    throw new Error(`Terminal lookup failed for ${live.seat}: ${current.error.reason}`);
  }
  if (current.value.episode !== live.episode || current.value.state === "exited") {
    return false;
  }
  const stopped = await client.kill(live.seat, digest([live.binding.launch, live.binding.realm.id]));
  if (!stopped.ok) {
    throw new Error(`Terminal holder stop failed for ${live.seat}: ${stopped.error.reason}`);
  }
  return stopped.value.isKilled;
}
