import type { Delivery } from "@seatd/host/process-signals.port";

/*
 * What a stop does with the system's answer to the one signal it sends a command's group
 * (`acp-command-stop.adapter.ts`). The signal follows a read that found the group's leader alive, so a refusal is
 * the system's word about the group at that instant, and nothing here turns one into a stop.
 */

/**
 * What became of the signal (`Delivery`, `@seatd/host/process-signals.port`): `sent` when the system took it; `gone`
 * when that life of the shell or its group has ended, which is a command that ended between the read and the signal;
 * `refused` when the system would not deliver it (as macOS does for a group whose processes have all exited) or what
 * the host shows is no longer the witnessed group; `unknown` when the host would not say, and nothing was sent.
 */
type SignalDelivery = Delivery;

/** What a stop does next: what it records of the signal, and how it answers. */
interface AfterSignal {
  /** `sent` completes the stop's record; `forget` removes it, so that a later stop may still signal the launch. */
  readonly mark: "sent" | "forget";
  /**
   * `joined`: the launch was signalled, and the stop waits to see it end. `none`: no longer running, with nothing
   * said of how it ended. `unsignalled`: nothing was signalled, and the answer is what is then read of the group:
   * no longer running when none of it runs, else that it could not be verified.
   */
  readonly answer: "joined" | "none" | "unsignalled";
}

const AFTER: Readonly<Record<SignalDelivery, AfterSignal>> = {
  sent: { mark: "sent", answer: "joined" },
  gone: { mark: "forget", answer: "none" },
  refused: { mark: "forget", answer: "unsignalled" },
  unknown: { mark: "forget", answer: "unsignalled" },
};

function afterSignal(delivery: SignalDelivery): AfterSignal {
  return AFTER[delivery];
}

export type { AfterSignal, SignalDelivery };
export { afterSignal };
