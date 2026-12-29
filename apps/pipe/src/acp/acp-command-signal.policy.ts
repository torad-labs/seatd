import type { Delivery } from "@seatd/host/process-signals.port";

/*
 * What a stop does with the system's answer to the one signal it sends a command's group
 * (`acp-command-stop.adapter.ts`). The signal follows a read that found the group's leader alive, so a refusal is
 * the system's word about the group at that instant, and nothing here turns one into a stop.
 */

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

/** macOS refuses a signal to a group whose processes have all exited, so what is left of it is read again. */
const AFTER: Readonly<Record<Delivery, AfterSignal>> = {
  sent: { mark: "sent", answer: "joined" },
  gone: { mark: "forget", answer: "none" },
  refused: { mark: "forget", answer: "unsignalled" },
  unknown: { mark: "forget", answer: "unsignalled" },
};

function afterSignal(delivery: Delivery): AfterSignal {
  return AFTER[delivery];
}

export type { AfterSignal };
export { afterSignal };
