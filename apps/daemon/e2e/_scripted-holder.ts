import { encodeSpawned } from "@seatd/holder-protocol/holder-encoders";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import {
  type SessionPeer,
  type SessionPeerRig,
  waitFor,
} from "#adapters/terminal-holder/_holder-session-peer.ts";
import { createTerminalHolderAdapter } from "#adapters/terminal-holder/terminal-holder.adapter.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { specFor } from "#features/seats/_held-terminals-world.ts";
import {
  createHeldTerminals,
  DEFAULT_HOLDING_LIMITS,
  type HeldTerminals,
} from "#features/seats/held-terminals.service.ts";
import type { SeatProcess } from "#features/seats/seat-launcher.port.ts";

/* The daemon's held terminals over a holder the test plays by hand: a framed peer on the holder's socket. */

/** The held terminals of a managed daemon, once the rig's peer has handed over a holder with no terminals. */
export async function takeOver(rig: SessionPeerRig): Promise<HeldTerminals> {
  const { logger } = rig;
  const holder = createTerminalHolderAdapter({
    ...rig,
    isManaged: true,
    holderMissing: "seatd-holder.service is not running",
    logger,
  });
  const holding = createHeldTerminals({
    holder,
    clock: rig.clock,
    logger,
    limits: DEFAULT_HOLDING_LIMITS,
    processes: createProcessSignals({ facts: hostFacts() }),
  });
  const taking = holding.takeOver();
  try {
    (await rig.peer()).handOver();
    const taken = await taking;
    if (!taken.ok) {
      throw new Error(taken.error.reason);
    }
    return holding;
  } catch (error) {
    holding.detach();
    throw error;
  }
}

/** Starts a seat on the held terminals, with the peer answering its spawn as terminal 1. */
export async function startOn(
  holding: HeldTerminals,
  { peer, seat }: { readonly peer: SessionPeer; readonly seat: string },
): Promise<SeatProcess> {
  const starting = holding.launcher.spawn(specFor(seat));
  const request = await waitFor(() => peer.messages.find((message) => message.kind === "spawn"));
  peer.send(encodeSpawned({ request: request.request, id: 1, pid: 515_000_000 }));
  const started = await starting;
  if (!started.ok) {
    throw new Error(started.error.reason);
  }
  return started.value;
}
