import type { ScreenVerdict } from "#kernel/screen-verdict.ts";
import { type FrameEvidence, frameEvidence } from "./frame-evidence.policy.ts";
import type { ScreenStateRule, ScreenStateRules } from "./screen-state.types.ts";
import { constraintsAllow } from "./screen-state-constraints.policy.ts";

function inputState(
  match: RegExpExecArray,
  evidence: FrameEvidence,
  rules: ScreenStateRules,
): "empty" | "ambiguous" | "typed" {
  const input = match.groups?.input;
  const span = match.indices?.groups?.input;
  if (input === undefined || span === undefined) {
    return "ambiguous";
  }
  if (input.trim() === "") {
    return "typed";
  }
  if (!rules.placeholder.test(input)) {
    return "typed";
  }
  const [start, end] = span;
  for (let i = start; i < end; i += 1) {
    if (evidence.text[i]?.trim() !== "" && !evidence.dim[i]) {
      if (evidence.isStyled) {
        return "typed";
      }
      return "ambiguous";
    }
  }
  return "empty";
}

/** The context, compiled to consume a whole prefix from its start, accounts for all of it. */
function matchesContext(prefix: string, context: RegExp | undefined): boolean {
  if (context === undefined) {
    return true;
  }
  context.lastIndex = 0;
  return context.test(prefix);
}

function verdictOf(
  rule: ScreenStateRule,
  rules: ScreenStateRules,
  evidence: FrameEvidence,
  match: RegExpExecArray,
): ScreenVerdict | undefined {
  if (!constraintsAllow(match, rule)) {
    return "unknown";
  }
  const prefix = evidence.text.slice(0, match.index);
  if (!matchesContext(prefix, rule.restContext ?? rules.defaultContext)) {
    return undefined;
  }
  const prefixRows = prefix.split("\n");
  const blocker = rule.rejectBefore;
  if (blocker !== undefined && prefixRows.some((row) => blocker.test(row))) {
    return undefined;
  }
  if (rule.isEmptyRequired || match.groups?.input !== undefined) {
    const input = inputState(match, evidence, rules);
    if (input === "typed" || (rule.isEmptyRequired && input !== "empty")) {
      return "unknown";
    }
  }
  return rule.state;
}

/** Pure, generic, fail-closed snapshot classification. All provider UI knowledge comes from JSON data. */
export function classifyScreen(frame: string, rules: ScreenStateRules | undefined): ScreenVerdict {
  if (rules === undefined) {
    return "unknown";
  }
  const evidence = frameEvidence(frame);
  if (evidence === undefined || evidence.text === "") {
    return "unknown";
  }
  const states = new Set<ScreenVerdict>();
  let current: ScreenVerdict = "unknown";
  for (const rule of rules.rules) {
    for (const match of evidence.text.matchAll(rule.pattern)) {
      const state = verdictOf(rule, rules, evidence, match);
      if (state !== undefined) {
        states.add(state);
        if (match.index + match[0].length === evidence.text.length) {
          current = state;
        }
      }
    }
  }
  if (states.size === 1) {
    return current;
  }
  return "unknown";
}
