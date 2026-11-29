import type { ResponseFrame } from "@seatd/protocol/messages.types";

/** Preserve the daemon's generic refusal code without interpreting human-readable reasons. */
export class BrowserReplyError extends Error {
  readonly code: string;

  constructor(response: Extract<ResponseFrame, { readonly ok: false }>) {
    super(response.reason);
    this.code = response.error;
  }
}
