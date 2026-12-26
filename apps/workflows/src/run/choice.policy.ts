import type { Controller, Fields } from "@seatd/workflow/reactions";
import { validOutput } from "@seatd/workflow/verify";
import type { Admission, Cut, Entry, Menu, Selection } from "./reactions.types.ts";

type Option = Selection["option"];

type Decision =
  | { readonly cut: Cut; readonly option?: never }
  | { readonly cut: Cut & { values: Fields }; readonly option: Option };

function deterministicBinary(values: Fields, field: string): "yes" | "no" {
  if (values[field] === true) {
    return "yes";
  }
  return "no";
}

function isInteractiveMode(mode: string): boolean {
  return mode === "control" || mode === "human" || mode === "model";
}

interface DecideOptions {
  readonly rule: Controller;
  readonly seq: number;
  readonly field?: string;
  readonly options?: readonly string[];
  readonly defaultOption?: string;
  readonly contextKeys?: readonly string[];
}

function selectFallback(values: Fields, options: DecideOptions, menuOptions: readonly string[]): string {
  if (options.field !== undefined) {
    return deterministicBinary(values, options.field);
  }
  return options.defaultOption ?? menuOptions[0] ?? "yes";
}

/** The menu belongs to the reduction that committed the patch, not to its triggering receipt. */
function decide(admission: Admission, cut: Cut & { values: Fields }, options: DecideOptions): Decision {
  const { rule, seq, contextKeys } = options;
  const menuOptions = options.options ?? ["yes", "no"];
  const { policy } = admission.plan.objective;
  const fallbackOption = selectFallback(cut.values, options, menuOptions);

  if (policy?.rule !== rule.id) {
    return { cut, option: fallbackOption };
  }
  const { choice: _old, selection: _last, actor: _previous, ...retired } = cut;
  if (cut.remaining <= (admission.plan.objective.duties?.length ?? 0)) {
    return { cut: { ...retired, phase: "closed", disposition: "exhausted", owner: admission.principal } };
  }
  const choices = cut.choices ?? 0;
  if (choices >= policy.limit) {
    if (policy.mode === "shadow" || policy.mode === "rule") {
      return { cut: retired, option: fallbackOption };
    }
    return { cut: { ...retired, phase: "closed", disposition: "exhausted", owner: admission.principal } };
  }
  const address = {
    run: admission.run ?? admission.binding.realm.run,
    decision: rule.id,
    revision: seq,
    checkpoint: policy.checkpoint,
  };
  let visibleKeys = policy.visible;
  if (visibleKeys.length === 0 && contextKeys !== undefined) {
    visibleKeys = contextKeys;
  }
  const visible = new Set(visibleKeys);
  const context = Object.fromEntries(Object.entries(cut.values).filter(([key]) => visible.has(key)));
  const choice: Menu = { ...address, role: policy.role, options: menuOptions, context };
  const { selection: _prior, actor: _actor, ...base } = cut;
  const next = { ...base, choices: choices + 1, choice };
  if (isInteractiveMode(policy.mode)) {
    return { cut: { ...next, phase: "choosing" } };
  }
  return { cut: { ...next, selection: { ...address, option: fallbackOption } }, option: fallbackOption };
}

const schema = {
  run: "string",
  decision: "string",
  revision: "number",
  checkpoint: "string",
  option: "string",
} as const;

function matches(menu: Menu, selection: unknown): selection is Selection {
  return (
    validOutput(schema, selection) &&
    Object.keys(selection).length === Object.keys(schema).length &&
    selection.run === menu.run &&
    selection.decision === menu.decision &&
    selection.revision === menu.revision &&
    selection.checkpoint === menu.checkpoint &&
    typeof selection.option === "string" &&
    menu.options.includes(selection.option)
  );
}

function resolveChoice(
  before: Cut,
  { input, seq, at }: Omit<Entry, "cut">,
): Cut & { selection: Selection; values: Fields } {
  const { choice, values, ...cut } = before;
  if (
    !(choice && values) ||
    input.kind !== "select" ||
    at >= cut.deadline ||
    seq !== choice.revision + 1 ||
    (input.actor !== "host" && input.actor !== choice.role) ||
    !matches(choice, input.selection)
  ) {
    throw new Error("Invalid or stale policy selection");
  }
  return { ...cut, values, selection: input.selection, actor: input.actor };
}

export { decide, isInteractiveMode, matches, resolveChoice };
