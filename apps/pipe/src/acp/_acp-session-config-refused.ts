import { desktopOf } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import type { PickerReply } from "./_acp-session-config-ledger.ts";

/* Whether `agy` later refused what a change was answered success for, for the picker's checks. */

/** `agy` refused the value a change asked for the next time it was asked for it, from the request on. */
function isRefusedWhenAsked(trace: Trace, reply: PickerReply): boolean {
  let option = "effort";
  if (reply.subtype === "set_model") {
    option = "model";
  }
  const asked = trace.find(
    (event, at) =>
      at > reply.sentAt &&
      event.kind === "config" &&
      event.option === option &&
      (reply.value === event.value || reply.value === desktopOf(event.value)),
  );
  return asked?.kind === "config" && asked.refusal !== undefined;
}

export { isRefusedWhenAsked };
