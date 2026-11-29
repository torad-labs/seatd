const MAX_MATCHER_CHARS = 256;
/** Real tool matchers (e.g. `mcp__.*`, `Edit|Write`) need at most a few quantifiers; capping bounds backtracking. */
const MAX_QUANTIFIERS = 4;
const LOOKAROUND_OPEN = /\(\?(?:[=!]|<[=!])/u;
const BRACE_QUANTIFIER_BODY = /^\d+(?:,\d*)?$/u;
const BACKREF_DIGIT = /^[1-9]$/u;
const GROUP_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const NON_CAPTURE_PREFIX = "(?:";
const NAMED_GROUP_PREFIX = "(?<";

interface QuantifierSpan {
  readonly next: number;
  readonly isQuantified: boolean;
  readonly isRepeating: boolean;
}

interface MatcherScanState {
  readonly groupHasAmbiguity: boolean[];
  isInClass: boolean;
  quantifiers: number;
  index: number;
}

function consumeLazyModifier(pattern: string, end: number): number {
  if (pattern[end] === "?") {
    return end + 1;
  }
  return end;
}

function readQuantifierSpan(pattern: string, index: number): QuantifierSpan {
  const char = pattern[index];
  if (char === "*" || char === "+") {
    return { next: consumeLazyModifier(pattern, index + 1), isQuantified: true, isRepeating: true };
  }
  if (char === "?") {
    return { next: consumeLazyModifier(pattern, index + 1), isQuantified: true, isRepeating: false };
  }
  if (char === "{") {
    const close = pattern.indexOf("}", index + 1);
    if (close !== -1 && BRACE_QUANTIFIER_BODY.test(pattern.slice(index + 1, close))) {
      return { next: consumeLazyModifier(pattern, close + 1), isQuantified: true, isRepeating: true };
    }
  }
  return { next: index, isQuantified: false, isRepeating: false };
}

function markCurrentGroupAmbiguous(state: MatcherScanState): void {
  state.groupHasAmbiguity[state.groupHasAmbiguity.length - 1] = true;
}

function recordQuantifier(state: MatcherScanState, span: QuantifierSpan): boolean {
  if (!span.isQuantified) {
    return true;
  }
  state.quantifiers += 1;
  if (state.quantifiers > MAX_QUANTIFIERS) {
    return false;
  }
  markCurrentGroupAmbiguous(state);
  return true;
}

function stepOpenGroup(pattern: string, state: MatcherScanState): boolean {
  if (pattern.startsWith(NON_CAPTURE_PREFIX, state.index)) {
    state.groupHasAmbiguity.push(false);
    state.index += NON_CAPTURE_PREFIX.length;
    return true;
  }
  if (pattern.startsWith(NAMED_GROUP_PREFIX, state.index)) {
    const nameStart = state.index + NAMED_GROUP_PREFIX.length;
    const close = pattern.indexOf(">", nameStart);
    if (close === -1 || !GROUP_NAME.test(pattern.slice(nameStart, close))) {
      return false;
    }
    state.groupHasAmbiguity.push(false);
    state.index = close + 1;
    return true;
  }
  if (pattern[state.index + 1] === "?") {
    return false;
  }
  state.groupHasAmbiguity.push(false);
  state.index += 1;
  return true;
}

function closeMatcherGroup(pattern: string, state: MatcherScanState): boolean {
  if (state.groupHasAmbiguity.length <= 1) {
    return false;
  }
  const hasInnerAmbiguity = state.groupHasAmbiguity.pop() === true;
  const quant = readQuantifierSpan(pattern, state.index + 1);
  if (quant.isRepeating && hasInnerAmbiguity) {
    return false;
  }
  if (!recordQuantifier(state, quant)) {
    return false;
  }
  if (hasInnerAmbiguity) {
    markCurrentGroupAmbiguous(state);
  }
  state.index = Math.max(state.index + 1, quant.next);
  return true;
}

function stepEscape(pattern: string, state: MatcherScanState): boolean {
  const next = pattern[state.index + 1];
  if (next === undefined) {
    return false;
  }
  if (!state.isInClass && (BACKREF_DIGIT.test(next) || (next === "k" && pattern[state.index + 2] === "<"))) {
    return false;
  }
  state.index += 2;
  return true;
}

function stepMatcherToken(pattern: string, state: MatcherScanState): boolean {
  const char = pattern[state.index] ?? "";
  if (char === "\\") {
    return stepEscape(pattern, state);
  }
  if (state.isInClass) {
    if (char === "]") {
      state.isInClass = false;
    }
    state.index += 1;
    return true;
  }
  if (char === "[") {
    state.isInClass = true;
    state.index += 1;
    return true;
  }
  if (char === "(") {
    return stepOpenGroup(pattern, state);
  }
  if (char === ")") {
    return closeMatcherGroup(pattern, state);
  }
  if (char === "|") {
    markCurrentGroupAmbiguous(state);
    state.index += 1;
    return true;
  }
  const quant = readQuantifierSpan(pattern, state.index);
  if (!recordQuantifier(state, quant)) {
    return false;
  }
  state.index = Math.max(state.index + 1, quant.next);
  return true;
}

/** Rejects nested/sequential repetition, backreferences, and lookarounds so untrusted matchers cannot ReDoS. */
function isSafeMatcherPattern(pattern: string): boolean {
  if (pattern.length > MAX_MATCHER_CHARS || LOOKAROUND_OPEN.test(pattern)) {
    return false;
  }
  const state: MatcherScanState = { groupHasAmbiguity: [false], isInClass: false, quantifiers: 0, index: 0 };
  while (state.index < pattern.length) {
    if (!stepMatcherToken(pattern, state)) {
      return false;
    }
  }
  return !state.isInClass && state.groupHasAmbiguity.length === 1;
}

export { isSafeMatcherPattern };
