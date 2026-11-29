import type { MessageChannelOutcome } from "#features/messaging/message-channel.port.ts";
/** Accepted-byte progress, not merely having opened a socket, decides whether replay is unsafe. */
export function incompletePeerWrite(bytesAccepted: number, reason: string): MessageChannelOutcome {
  if (bytesAccepted === 0) {
    return { kind: "refused", reason, retryable: true };
  }
  return { kind: "uncertain", reason };
}
