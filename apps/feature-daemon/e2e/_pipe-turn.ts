import { awaitDelivery } from "./_awaits.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";

// The daemon retains a held delivery until this same session reconnects. A test must
// observe that one ID throughout recovery, including if the launcher has not polled yet.
const TAKEN_STATES: readonly string[] = ["actuated", "confirmed"];
const ENDED_STATES: readonly string[] = [...TAKEN_STATES, "unverifiable", "failed"];

interface Turn {
  readonly seat: string;
  readonly words: string;
}

export async function turnTo(daemon: Pick<BootedDaemon, "root" | "host">, turn: Turn): Promise<string> {
  const sent = unwrap(
    await daemon.host.sendMessage({
      seat: turn.seat,
      text: turn.words,
      delivery: "terminal",
      verbatim: true,
    }),
  );
  const row = await awaitDelivery(daemon, sent.messageId, { states: ENDED_STATES });
  if (!TAKEN_STATES.includes(row.state)) {
    throw new Error(
      `the turn to ${turn.seat} ended ${row.state}: ${row.failureReason ?? "no failure reason given"}`,
    );
  }
  return row.state;
}
