import type { CheckObjective, Controller, Fields, Policy } from "@seatd/program/reactions";
import { validOutput } from "@seatd/program/schema";
import { released } from "./finalizer.policy.ts";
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
  readonly view?: Fields;
}

function selectFallback(values: Fields, options: DecideOptions, menuOptions: readonly string[]): string {
  if (options.field !== undefined) {
    return deterministicBinary(values, options.field);
  }
  return options.defaultOption ?? menuOptions[0] ?? "yes";
}

function admittedMoves(options: DecideOptions): readonly string[] {
  const menu = options.options ?? ["yes", "no"];
  if (!options.view) {
    return menu;
  }
  const moves: unknown = options.view.moves;
  if (
    Array.isArray(moves) &&
    moves.length > 0 &&
    moves.every((key: unknown) => typeof key === "string" && menu.includes(key)) &&
    new Set(moves).size === moves.length
  ) {
    return moves;
  }
  throw new Error(`${options.rule.id}: expected distinct moves within the admitted menu`);
}

function attendedChoice(
  admission: Admission,
  cut: Cut & { values: Fields },
  options: DecideOptions,
  menuOptions: readonly string[],
): Decision {
  const { rule, seq, contextKeys } = options;
  const { selection: _selection, actor: _actor, ...base } = cut;
  const context =
    options.view ??
    Object.fromEntries(Object.entries(cut.values).filter(([key]) => contextKeys?.includes(key)));
  const choice: Menu = {
    run: admission.run ?? admission.binding.realm.run,
    decision: rule.id,
    revision: seq,
    checkpoint: "attended",
    role: "host",
    options: menuOptions,
    context,
  };
  return { cut: { ...base, phase: "choosing", choice } };
}

function choiceLimit(
  admission: Admission,
  cut: Cut & { values: Fields },
  options: {
    readonly choices: number;
    readonly policy: { readonly limit: number; readonly mode: string };
    readonly isManual: boolean;
    readonly fallbackOption: string;
  },
): Decision | undefined {
  const { choices, policy, isManual, fallbackOption } = options;
  const { choice: _old, selection: _last, actor: _previous, ...retired } = cut;
  if (cut.remaining <= (admission.plan.objective.duties?.length ?? 0)) {
    return { cut: { ...retired, phase: "closed", disposition: "exhausted", owner: admission.principal } };
  }
  if (choices >= policy.limit) {
    if (!isManual && (policy.mode === "shadow" || policy.mode === "rule")) {
      return { cut: retired, option: fallbackOption };
    }
    return { cut: { ...retired, phase: "closed", disposition: "exhausted", owner: admission.principal } };
  }
  return undefined;
}

function visibleContext(values: Fields, options: DecideOptions, keys: readonly string[]): Fields {
  const { contextKeys } = options;
  let visibleKeys = keys;
  if (visibleKeys.length === 0 && contextKeys !== undefined) {
    visibleKeys = contextKeys;
  }
  const visible = new Set(visibleKeys);
  return options.view ?? Object.fromEntries(Object.entries(values).filter(([key]) => visible.has(key)));
}

function declaredPolicyFor(objective: CheckObjective, ruleId: string): Policy | undefined {
  if (objective.policies !== undefined) {
    return objective.policies.find((entry) => entry.rule === ruleId);
  }
  if (objective.policy?.rule === ruleId) {
    return objective.policy;
  }
  return undefined;
}

function choicesUsedFor(
  objective: CheckObjective,
  cut: Pick<Cut, "choices" | "policyChoices">,
  options: { readonly ruleId: string },
): number {
  if (objective.policies !== undefined) {
    return cut.policyChoices?.[options.ruleId] ?? 0;
  }
  return cut.choices ?? 0;
}

function activePolicyAt(policy: Policy, choiceNumber: number): Policy {
  const override = policy.overrides?.findLast(({ fromChoice }) => fromChoice <= choiceNumber);
  if (!override) {
    return policy;
  }
  return {
    ...policy,
    mode: override.mode,
    checkpoint: override.checkpoint,
    ...(override.learning !== undefined && { learning: override.learning }),
    ...(override.runner !== undefined && { runner: override.runner }),
  };
}

function committedChoicePolicy(
  objective: CheckObjective,
  cut: Pick<Cut, "choices" | "policyChoices">,
  options: { readonly ruleId: string },
): Policy | undefined {
  const declared = declaredPolicyFor(objective, options.ruleId);
  if (!declared) {
    return undefined;
  }
  return activePolicyAt(declared, Math.max(1, choicesUsedFor(objective, cut, options)));
}

function buildPolicyDecision(
  admission: Admission,
  cut: Cut & { values: Fields },
  options: {
    readonly decideOptions: DecideOptions;
    readonly policy: Policy;
    readonly ruleChoices: number;
    readonly fallbackOption: string;
    readonly menuOptions: readonly string[];
    readonly isManual: boolean;
  },
): Decision {
  const { decideOptions, policy, ruleChoices, fallbackOption, menuOptions, isManual } = options;
  const { rule, seq } = decideOptions;
  const exhausted = choiceLimit(admission, cut, {
    choices: ruleChoices,
    policy,
    isManual,
    fallbackOption,
  });
  if (exhausted !== undefined) {
    return exhausted;
  }
  const address = {
    run: admission.run ?? admission.binding.realm.run,
    decision: rule.id,
    revision: seq,
    checkpoint: policy.checkpoint,
  };
  const choice: Menu = {
    ...address,
    role: policy.role,
    ...(!admission.isLegacyReduction && { policyMode: policy.mode }),
    ...(policy.learning !== undefined && { isLearningAllowed: policy.learning }),
    options: menuOptions,
    context: visibleContext(cut.values, decideOptions, policy.visible),
  };
  const { selection: _prior, actor: _actor, ...base } = cut;
  const next = {
    ...base,
    choices: (cut.choices ?? 0) + 1,
    ...(admission.plan.objective.policies !== undefined && {
      policyChoices: { ...cut.policyChoices, [rule.id]: ruleChoices + 1 },
    }),
    choice,
  };
  if (isManual || isInteractiveMode(policy.mode)) {
    return { cut: { ...next, phase: "choosing" } };
  }
  return { cut: { ...next, selection: { ...address, option: fallbackOption } }, option: fallbackOption };
}

/** The menu belongs to the reduction that committed the patch, not to its triggering receipt. */
function decide(admission: Admission, cut: Cut & { values: Fields }, options: DecideOptions): Decision {
  const menuOptions = admittedMoves(options);
  const { objective } = admission.plan;
  const declared = declaredPolicyFor(objective, options.rule.id);
  const ruleChoices = choicesUsedFor(objective, cut, { ruleId: options.rule.id });
  const policy = declared && activePolicyAt(declared, ruleChoices + 1);
  const isManual =
    !admission.isLegacyReduction &&
    objective.mode === "attended" &&
    options.options !== undefined &&
    options.defaultOption === undefined;
  if (isManual && !policy) {
    return attendedChoice(admission, cut, options, menuOptions);
  }
  const fallbackOption = selectFallback(cut.values, options, menuOptions);
  if (!policy) {
    return { cut, option: fallbackOption };
  }
  return buildPolicyDecision(admission, cut, {
    decideOptions: options,
    policy,
    ruleChoices,
    fallbackOption,
    menuOptions,
    isManual,
  });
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

function expireChoice(admission: Admission, before: Cut, seq: number): Cut {
  const { choice: _menu, ...cut } = before;
  return {
    ...cut,
    ...released(cut),
    phase: "closed",
    disposition: "expired",
    cause: seq,
    owner: admission.principal,
  };
}

export { committedChoicePolicy, decide, expireChoice, matches, resolveChoice };
