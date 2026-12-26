import type { Controller, Fields } from "@seatd/workflow/reactions";
import { validOutput } from "@seatd/workflow/verify";
import type { Admission, Cut, Entry, Menu, Selection } from "./reactions.types.ts";

type Option = Selection["option"];

type Decision =
  | { readonly cut: Cut; readonly option?: never }
  | { readonly cut: Cut & { values: Fields }; readonly option: Option };

function deterministic(values: Fields, field: string): Option {
  if (values[field] === true) {
    return "yes";
  }
  return "no";
}

/** The menu belongs to the reduction that committed the patch, not to its triggering receipt. */
function decide(
  admission: Admission,
  cut: Cut & { values: Fields },
  { rule, seq, field }: { rule: Controller; seq: number; field: string },
): Decision {
  const { policy } = admission.plan.objective;
  const option = deterministic(cut.values, field);
  if (policy?.rule !== rule.id) {
    return { cut, option };
  }
  const { choice: _old, selection: _last, actor: _previous, ...retired } = cut;
  if (cut.remaining <= (admission.plan.objective.duties?.length ?? 0)) {
    return { cut: { ...retired, phase: "closed", disposition: "exhausted", owner: admission.principal } };
  }
  const choices = cut.choices ?? 0;
  if (choices >= policy.limit) {
    if (policy.mode === "shadow") {
      return { cut: retired, option };
    }
    return { cut: { ...retired, phase: "closed", disposition: "exhausted", owner: admission.principal } };
  }
  const address = {
    run: admission.run ?? admission.binding.realm.run,
    decision: rule.id,
    revision: seq,
    checkpoint: policy.checkpoint,
  };
  const visible = new Set(policy.visible);
  const context = Object.fromEntries(Object.entries(cut.values).filter(([key]) => visible.has(key)));
  const choice: Menu = { ...address, role: policy.role, options: ["yes", "no"], context };
  const { selection: _prior, actor: _actor, ...base } = cut;
  const next = { ...base, choices: choices + 1, choice };
  if (policy.mode === "control") {
    return { cut: { ...next, phase: "choosing" } };
  }
  return { cut: { ...next, selection: { ...address, option } }, option };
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
    (selection.option === "yes" || selection.option === "no")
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

export { decide, matches, resolveChoice };
