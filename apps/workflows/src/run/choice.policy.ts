import type { Controller, Fields } from "@seatd/workflow/reactions";
import { validOutput } from "@seatd/workflow/schema";
import { cancelAllAwakeables, drainFinalizers } from "./finalizer.policy.ts";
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

/** The menu belongs to the reduction that committed the patch, not to its triggering receipt. */
function decide(admission: Admission, cut: Cut & { values: Fields }, options: DecideOptions): Decision {
  const { rule, seq } = options;
  const menuOptions = admittedMoves(options);
  const { policy: declared, mode } = admission.plan.objective;
  const choices = cut.choices ?? 0;
  const override = declared?.overrides?.findLast(({ fromChoice }) => fromChoice <= choices + 1);
  const policy = declared && { ...declared, ...override };
  const manual =
    !admission.isLegacyReduction &&
    mode === "attended" &&
    options.options !== undefined &&
    options.defaultOption === undefined;
  if (manual && policy?.rule !== rule.id) {
    return attendedChoice(admission, cut, options, menuOptions);
  }
  const fallbackOption = selectFallback(cut.values, options, menuOptions);

  if (policy?.rule !== rule.id) {
    return { cut, option: fallbackOption };
  }
  const exhausted = choiceLimit(admission, cut, { choices, policy, isManual: manual, fallbackOption });
  if (exhausted !== undefined) {
    return exhausted;
  }
  const address = {
    run: admission.run ?? admission.binding.realm.run,
    decision: rule.id,
    revision: seq,
    checkpoint: policy.checkpoint,
  };
  const context = visibleContext(cut.values, options, policy.visible);
  const choice: Menu = {
    ...address,
    role: policy.role,
    ...(!admission.isLegacyReduction && { policyMode: policy.mode }),
    ...(policy.learning !== undefined && { isLearningAllowed: policy.learning }),
    options: menuOptions,
    context,
  };
  const { selection: _prior, actor: _actor, ...base } = cut;
  const next = { ...base, choices: choices + 1, choice };
  if (manual || isInteractiveMode(policy.mode)) {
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

function expireChoice(admission: Admission, before: Cut, seq: number): Cut {
  const { choice: _menu, ...cut } = before;
  const finalizers = drainFinalizers(cut.finalizers);
  const awakeables = cancelAllAwakeables(cut.awakeables);
  return {
    ...cut,
    ...(finalizers !== undefined && { finalizers }),
    ...(awakeables !== undefined && { awakeables }),
    phase: "closed",
    disposition: "expired",
    cause: seq,
    owner: admission.principal,
  };
}

export { decide, expireChoice, matches, resolveChoice };
