/*
 * What a stop does with the system's answer to the one signal it sends a command's group
 * (`acp-command-stop.adapter.ts`). The signal follows a read that found the group's leader alive, so a refusal is
 * the system's word about the group at that instant, and nothing here turns one into a stop.
 */

/**
 * What became of the signal: `sent` when the system took it; `gone` when it knows no such group (`ESRCH`), which
 * is a command that ended between the read and the signal; `refused` when it would not deliver it (`EPERM`), as macOS
 * does for a group whose processes have all exited, and any system does for one this user may not signal.
 */
type SignalDelivery = "sent" | "gone" | "refused";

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
};

/**
 * What the code of a failed signal says became of it; nothing for a failure that is neither, which is not a refusal
 * the stop can answer for and is thrown on.
 */
function deliveryOfFailure(code: string | undefined): Exclude<SignalDelivery, "sent"> | undefined {
  if (code === "ESRCH") {
    return "gone";
  }
  if (code === "EPERM") {
    return "refused";
  }
  return undefined;
}

function afterSignal(delivery: SignalDelivery): AfterSignal {
  return AFTER[delivery];
}

export type { AfterSignal, SignalDelivery };
export { afterSignal, deliveryOfFailure };
