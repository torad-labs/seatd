import { required } from "../../stream/operation-value.policy.ts";
import { digest, type View } from "./agy-editor.policy.ts";
import type { Action, TerminalKeyboard } from "./agy-terminal-keyboard.types.ts";

function applyControl(io: TerminalKeyboard, v: View): void {
  const { action } = io;
  if (!action) {
    return;
  }
  if (!action.isIssued) {
    issue(io, v, action);
    return;
  }
  if (
    action.kind === "recall" &&
    v.rows.length === 0 &&
    v.draft &&
    digest(v.draft) === io.refs.get(action.target)?.fingerprint
  ) {
    action.kind = "clear";
    io.put(io.ui.keys.clear);
  } else if (action.kind === "clear" && v.rows.length === 0 && !v.draft && !io.write) {
    io.observe({ kind: "pendingRows", id: action.id, previous: io.visibleCount, members: [] });
    io.visibleCount = 0;
    io.refs.delete(action.target);
    io.resolve("recalled");
  }
}
function issue(io: TerminalKeyboard, v: View, action: Action): void {
  const group = Array.from(io.refs.keys()).slice(-action.count);
  if (v.draft || group[0] !== action.target || !io.same(v, group)) {
    return;
  }
  action.isIssued = true;
  let selectedGesture: string;
  if (action.kind === "promote") {
    selectedGesture = io.ui.keys.alternate;
  } else {
    selectedGesture = io.ui.keys.recall;
  }
  io.put(selectedGesture);
  let selectedVerb: "promote" | "recall";
  if (action.kind === "promote") {
    selectedVerb = "promote";
  } else {
    selectedVerb = "recall";
  }
  io.observe({
    kind: "terminalGesture",
    id: action.id,
    target: action.target,
    count: action.count,
    action: selectedVerb,
  });
}
// AGY can log multiple pastes in one USER_INPUT. Match complete spans
// at the original paste lengths, including embedded LFs and duplicates.
function receiptIds(io: TerminalKeyboard, text: string): string[] {
  const ids: string[] = [];
  let offset = 0;
  for (const [id, ref] of io.refs) {
    const end = offset + ref.length;
    if ((end !== text.length && text[end] !== "\n") || digest(text.slice(offset, end)) !== ref.fingerprint) {
      if (ids.length > 0) {
        return [];
      }
    } else {
      ids.push(id);
      if (end === text.length) {
        return ids;
      }
      offset = end + 1;
    }
  }
  return [];
}
function receipt(io: TerminalKeyboard, text: string, step: number): string[] {
  const a = io.action;
  const group = receiptIds(io, text);
  const count = group.length;
  if (!count) {
    return group;
  }
  io.observe({ kind: "inputReceipt", id: required(group[0]), step, members: group });
  for (const [ordinal, id] of group.entries()) {
    const address = io.refs.get(id);
    io.refs.delete(id);
    if (io.write?.id === id) {
      io.release(io.write);
    }
    if (address?.isAtIdle === true && address.witnessed !== true) {
      io.observe({ kind: "ownerRead", id, step });
    } else {
      io.observe({ kind: "pickup", id, step, ordinal, count });
    }
  }
  io.keyboardChanged();
  if (a && group.includes(a.target)) {
    complete(io, a, count);
  }
  return group;
}
function complete(io: TerminalKeyboard, a: Action, count: number): void {
  // The only definitive late case: an addressed USER_INPUT overtook a
  // control while no gesture had yet been written. Otherwise ambiguity stays explicit.
  if (a.isIssued && a.kind === "promote" && count === a.count) {
    // Independent native USER_INPUT, never a keyboard decoration. There
    // is no provider-issued gesture ID, so retain this attribution limit.
    a.isReceived = true;
    io.confirmPromotion();
  } else {
    let selectedValue: "uncertain" | "too_late";
    if (a.isIssued) {
      selectedValue = "uncertain";
    } else {
      selectedValue = "too_late";
    }
    io.resolve(selectedValue);
  }
}

export { applyControl, receipt };
