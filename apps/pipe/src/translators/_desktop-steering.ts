import { user } from "./_desktop-cases.ts";
import { a, b, c, uuid } from "./_desktop-samples.ts";
import { desktopKeys } from "./desktop-keys.policy.ts";
import type { DesktopInput } from "./desktop-wire.policy.ts";

const FIRST_NOTICE = 501;
type Click = Readonly<Record<"capability" | "accepted" | "equal" | "late" | "removable", boolean>> & {
  readonly mode: "held" | "deferred";
};
interface Trace {
  selected: string[];
  pressed: string;
  arrival: { id: string; text: string };
  arrivalAfter: number;
  boundary: number;
  sent: DesktopInput[];
  removed: DesktopInput | undefined;
}
function selectedIds(example: Click, extra: readonly string[]): string[] {
  if (example.accepted) {
    return [b];
  }
  return [a, b, ...extra];
}
function targets(example: Click, selected: string[], head: string): string[] {
  if (example.late) {
    return selected;
  }
  return [head];
}
/** One local desktop action. No knowledge of provider events, timers or opportunities. */
function clickTrace(caseOf: Click, extra: readonly string[] = [], pressedRow?: string): Trace {
  const sent: DesktopInput[] = [];
  let removed: DesktopInput | undefined;
  const arrival = { id: c, text: "C" };
  const selected = selectedIds(caseOf, extra);
  const text = (key: string): string => {
    if (caseOf.equal || key === a) {
      return "A";
    }
    if (key === b) {
      return "B";
    }
    return ["D", "E", "F"][extra.indexOf(key)] ?? "";
  };
  const held = caseOf.mode === "held";
  // The renderer forwards the pressed UUID and the eligible suffix
  // independently. A group operation always starts with the first member.
  const pressed = pressedRow ?? selected.at(-1);
  if (!(pressed && selected.includes(pressed))) {
    throw new Error("outside eligible group");
  }
  const [head, ...tail] = selected;
  if (head === undefined || head.length === 0) {
    throw new Error("no eligible input");
  }
  if (held) {
    for (const _id of selected) {
      sent.push({
        type: "control_request",
        id: uuid(sent.length + FIRST_NOTICE),
        name: "set_message_waiting",
        payload: { waiting: true },
      });
    }
  }
  const boundary = sent.length;
  if (held && !caseOf.capability) {
    // Enqueuing the escalated head first flushes other eligible held inputs.
    for (const id of tail) {
      sent.push(user(id, text(id), "next"));
    }
    sent.push(user(head, text(head), "now"));
  } else {
    for (const id of selected) {
      sent.push(user(id, text(id), "next"));
    }
    removed = promote(caseOf, { selected, sent, head, boundary, text });
  }
  return { pressed, selected, arrival, arrivalAfter: boundary + 1, boundary, sent, removed };
}
function promote(
  caseOf: Click,
  {
    selected,
    sent,
    head,
    boundary,
    text,
  }: {
    selected: string[];
    sent: DesktopInput[];
    head: string;
    boundary: number;
    text(id: string): string;
  },
): DesktopInput | undefined {
  let removed: DesktopInput | undefined;
  if (caseOf.capability) {
    for (const id of targets(caseOf, selected, head)) {
      sent.push({
        type: "control_request",
        id: uuid(sent.length + FIRST_NOTICE),
        name: "update_queued_message",
        payload: { [desktopKeys.messageUuid]: id, priority: "now" },
      });
    }
  } else if (caseOf.removable) {
    // A successful local remove means this input never crossed the transport.
    [removed] = sent.splice(boundary, 1);
    sent.push(user(head, text(head), "now"));
  } else {
    for (const id of selected) {
      sent.push({
        type: "control_request",
        id: uuid(sent.length + FIRST_NOTICE),
        name: "cancel_async_message",
        payload: { [desktopKeys.messageUuid]: id },
      });
    }
  }
  return removed;
}
function clickCases(): Click[] {
  const flags = [false, true];
  return (["held", "deferred"] as const).flatMap((mode) =>
    flags.flatMap((capability) =>
      flags.flatMap((accepted) =>
        flags.flatMap((equal) =>
          branches({ mode, capability, accepted, equal, late: false, removable: false }),
        ),
      ),
    ),
  );
}
function branches(example: Click): Click[] {
  const { mode, capability, accepted } = example;
  const cases = [example];
  if (capability && !accepted) {
    cases.push({ ...example, late: true });
  }
  if (!(capability || accepted) && mode === "deferred") {
    cases.push({ ...example, removable: true });
  }
  return cases;
}

export type { Click, Trace };
export { clickCases, clickTrace };
