import { a, b, c, user, uuid } from "./_desktop-cases.ts";
import type { DesktopInput } from "./desktop-wire.policy.ts";

interface Click {
  readonly mode: "held" | "deferred";
  readonly capability: boolean;
  readonly accepted: boolean;
  readonly equal: boolean;
  readonly late: boolean;
  readonly removable: boolean;
}

/** One local desktop action. No knowledge of provider events, timers or opportunities. */
function clickTrace(caseOf: Click) {
  const sent: DesktopInput[] = [];
  let removed: DesktopInput | undefined;
  const arrival = { id: c, text: "C" };
  const selected = caseOf.accepted ? [b] : [a, b];
  const text = (key: string): string => (key === b && !caseOf.equal ? "B" : "A");
  const held = caseOf.mode === "held";
  const [head, ...tail] = selected;
  if (!head) throw new Error("no eligible input");
  if (held) {
    for (const id of selected) {
      sent.push({
        type: "control_request",
        id: uuid(sent.length + 501),
        name: "set_message_waiting",
        data: { waiting: true },
      });
    }
  }
  const boundary = sent.length;
  if (held && !caseOf.capability) {
    // Enqueuing the escalated head first flushes other eligible held inputs.
    for (const id of tail) sent.push(user(id, text(id), "next"));
    sent.push(user(head, text(head), "now"));
  } else {
    for (const id of selected) sent.push(user(id, text(id), "next"));
    if (caseOf.capability) {
      for (const id of caseOf.late ? selected : [head]) {
        sent.push({
          type: "control_request",
          id: uuid(sent.length + 501),
          name: "update_queued_message",
          data: { message_uuid: id, priority: "now" },
        });
      }
    } else if (caseOf.removable) {
      // A successful local remove means this input never crossed the transport.
      removed = sent.splice(boundary, 1)[0];
      sent.push(user(head, text(head), "now"));
    } else {
      for (const id of selected) {
        sent.push({
          type: "control_request",
          id: uuid(sent.length + 501),
          name: "cancel_async_message",
          data: { message_uuid: id },
        });
      }
    }
  }
  return { selected, arrival, arrivalAfter: boundary + 1, boundary, sent, removed };
}
function clickCases(): Click[] {
  const cases: Click[] = [];
  for (const mode of ["held", "deferred"] as const) {
    for (const capability of [false, true]) {
      for (const accepted of [false, true]) {
        for (const equal of [false, true]) {
          const example: Click = { mode, capability, accepted, equal, late: false, removable: false };
          cases.push(example);
          if (capability && !accepted) cases.push({ ...example, late: true });
          if (!(capability || accepted) && mode === "deferred") cases.push({ ...example, removable: true });
        }
      }
    }
  }
  return cases;
}

export { clickCases, clickTrace };
