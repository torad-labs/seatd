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
    digest(v.draft) === io.refs.get(action.target)
  ) {
    action.kind = "clear";
    io.put(io.ui.keys.clear);
  } else if (action.kind === "clear" && v.rows.length === 0 && !v.draft && !io.write) {
    io.observe({ kind: "pendingRows", id: action.id, previous: io.visibleCount, members: [] });
    io.visibleCount = 0;
    io.refs.delete(action.target);
    io.witnessed.delete(action.target);
    io.resolve("recalled");
  }
}
function issue(io: TerminalKeyboard, v: View, action: Action): void {
  if (v.draft || !io.same(v) || v.rows.length !== action.count) {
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
function receipt(io: TerminalKeyboard, text: string, step: number): boolean {
  const ids = Array.from(io.refs.keys());
  const actual = digest(text);
  const a = io.action;
  const index = ids.findIndex((id) => io.witnessed.get(id) === actual);
  // A lone accepted prompt may reach the log before the first redraw.
  // Without a witnessed prefix, it cannot account for two messages.
  let count: number;
  if (index >= 0) {
    count = index + 1;
  } else if (ids.length === 1 && io.refs.get(required(ids[0])) === actual) {
    count = 1;
  } else {
    count = 0;
  }
  if (!count) {
    return false;
  }
  const group = ids.slice(0, count);
  io.observe({ kind: "inputReceipt", id: required(group[0]), step, members: group });
  for (const [ordinal, id] of group.entries()) {
    if (io.foldedAddress === id) {
      io.foldedAddress = undefined;
    }
    io.refs.delete(id);
    io.witnessed.delete(id);
    if (io.write?.id === id) {
      io.release(io.write);
    }
    io.observe({ kind: "pickup", id, step, ordinal, count });
  }
  // The next owner view, not a cached concatenation, identifies any suffix.
  io.witnessed.clear();
  io.keyboardChanged();
  if (a && group.includes(a.target)) {
    complete(io, a, count);
  }
  return true;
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
