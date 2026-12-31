import { required } from "../../stream/operation-value.policy.ts";
import { digest, type View } from "./agy-editor.policy.ts";
import type { Action, TerminalKeyboard } from "./agy-terminal-keyboard.types.ts";

function applyControl(io: TerminalKeyboard, v: View): void {
  const { action } = io;
  if (!action) {
    return;
  }
  if (!action.isIssued) {
    if (!v.draft && v.rows.length === 0) {
      io.resolve("uncertain");
    } else {
      issue(io, v, action);
    }
    return;
  }
  if (action.kind === "promote") {
    io.confirmPromotion();
    return;
  }
  if (action.kind === "recall" && v.rows.length === 0 && !v.draft) {
    io.resolve("uncertain");
    return;
  }
  if (
    action.kind === "recall" &&
    v.rows.length === 0 &&
    v.draft &&
    digest(v.draft) === io.inputIds.get(action.target)?.fingerprint
  ) {
    action.kind = "clear";
    io.put(io.ui.keys.clear);
  } else if (action.kind === "clear" && v.rows.length === 0 && !v.draft && !io.write) {
    io.observe({ kind: "pendingRows", id: action.id, previous: io.visibleCount, members: [] });
    io.visibleCount = 0;
    io.inputIds.delete(action.target);
    io.resolve("recalled");
  }
}
function issue(io: TerminalKeyboard, v: View, action: Action): void {
  const group = Array.from(io.inputIds.keys()).slice(-action.count);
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
function span(io: TerminalKeyboard, text: string, keys: string[], start: number): string[] | undefined {
  let offset = 0;
  for (let index = start; index < keys.length; index += 1) {
    const ref = required(io.inputIds.get(required(keys[index])));
    const end = offset + ref.length;
    if ((end !== text.length && text[end] !== "\n") || digest(text.slice(offset, end)) !== ref.fingerprint) {
      return;
    }
    if (end === text.length) {
      return keys.slice(start, index + 1);
    }
    offset = end + 1;
  }
  return undefined;
}

// A single owner read can disambiguate repeated bodies only when every
// pending deferred paste is covered, in order, with no residual span.
function completeCover(io: TerminalKeyboard, inputs: readonly string[]): boolean {
  if (
    inputs.length < 2 ||
    io.action ||
    Array.from(io.inputIds.values()).some((ref) => ref.kind !== "defer" || ref.isDirected)
  ) {
    return false;
  }
  const keys = Array.from(io.inputIds.keys());
  let start = 0;
  for (const text of inputs) {
    const part = span(io, text, keys, start);
    if (!part) {
      return false;
    }
    start += part.length;
  }
  return start === keys.length;
}
function addresses(io: TerminalKeyboard, text: string, hasCover: boolean): string[] {
  const keys = Array.from(io.inputIds.keys());
  if (hasCover) {
    return span(io, text, keys, 0) ?? [];
  }
  const candidates = keys.map((_, index) => span(io, text, keys, index)).filter((ids) => ids !== undefined);
  const [only] = candidates;
  if (!only || candidates.length === 1) {
    return only ?? [];
  }
  // The complete native pending display is independent evidence for the
  // order of identical rows. A missing row or a different split is ambiguous.
  const visible = io.addressedView();
  if (
    visible &&
    io.same(visible, keys) &&
    only[0] === keys[0] &&
    candidates.every((ids) => ids.length === 1)
  ) {
    return only;
  }
  const uncertain = new Set(candidates.flat());
  for (const id of uncertain) {
    io.observe({ kind: "unresolvedInput", id });
  }
  return [];
}
function receipt(io: TerminalKeyboard, text: string, step: number, hasCover = false): string[] {
  const a = io.action;
  const group = addresses(io, text, hasCover);
  const count = group.length;
  if (!count) {
    return group;
  }
  io.observe({ kind: "inputReceipt", id: required(group[0]), step, members: group });
  for (const [ordinal, id] of group.entries()) {
    const address = io.inputIds.get(id);
    io.inputIds.delete(id);
    if (io.write?.id === id) {
      io.release(io.write);
    }
    if (address?.kind === "submit") {
      io.observe({ kind: "ownerRead", id, step });
    } else {
      io.observe({ kind: "pickup", id, step, ordinal, count });
    }
  }
  io.keyboardChanged();
  if (a && group.includes(a.target)) {
    complete(io, a, count, step);
  }
  return group;
}
function complete(io: TerminalKeyboard, a: Action, count: number, step: number): void {
  // The only definitive late case: an addressed USER_INPUT overtook a
  // control while no gesture had yet been written. Otherwise ambiguity stays explicit.
  if (a.isIssued && a.kind === "promote" && count === a.count) {
    // Independent native USER_INPUT, never a keyboard decoration. There
    // is no provider-issued gesture ID, so retain this attribution limit.
    a.step = step;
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

export { applyControl, completeCover, receipt };
