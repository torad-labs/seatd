import { expr } from "@seatd/program/expr";
import {
  type Binding,
  type Expr,
  type FieldSchema,
  type Fields,
  type Reducer,
  reduce,
  type Shape,
} from "@seatd/program/program";

interface ResolvedRoleAction {
  readonly binding: Binding;
  readonly actionKey: string;
  readonly inputShape: Shape;
  readonly outcomes: Readonly<Record<string, Shape>>;
  readonly reads?: Readonly<Record<string, string>>;
}

interface RoleInputMappingOptions {
  readonly actionKey?: string;
  readonly reads?: Readonly<Record<string, string>>;
}

const STATE_FIELD_ALIASES: Readonly<Record<string, string>> = {
  era: "era",
  round: "era",
  completedEras: "completedEras",
  gap: "lastGap",
  category: "lastGap",
  stalledCategory: "lastGap",
  playbookJson: "playbookJson",
  playbookRef: "playbookJson",
  activeLoopId: "activeLoopId",
  child: "lastChild",
  candidate: "lastChild",
  candidateLabel: "candidateLabel",
  verdict: "reviewVerdict",
  reviewVerdict: "reviewVerdict",
  proposedChange: "reviewProposedChange",
  reviewProposedChange: "reviewProposedChange",
  predictedResult: "reviewPredictedResult",
  reviewPredictedResult: "reviewPredictedResult",
  cause: "reviewCause",
  reviewCause: "reviewCause",
  lastRefusal: "lastRefusal",
  triesPath: "triesPath",
  logsPath: "logsPath",
  dataPath: "dataPath",
  mlflowUri: "mlflowUri",
  historyPath: "historyPath",
  contextSummary: "contextSummary",
  subject: "subject",
};

const PRIMITIVE_DEFAULTS: Readonly<Record<string, Fields[string]>> = {
  string: "",
  number: 0,
  boolean: false,
  null: null,
};

function resolveBranchOutcomeShape(customShape: Shape | undefined): Shape {
  if (customShape === undefined) {
    return { child: "string" };
  }
  if (Object.hasOwn(customShape, "child") && customShape.child !== "string") {
    throw new Error('Organism branchOutcomeShape field "child" must be "string"');
  }
  return { child: "string", ...customShape };
}

function defaultObjectValue(
  fieldSchema: Extract<FieldSchema, { readonly kind: "object" }>,
  fieldName: string,
): Fields[string] {
  const requiredKeys = fieldSchema.required ?? Object.keys(fieldSchema.properties);
  const record: Record<string, Fields[string]> = {};
  for (const key of requiredKeys) {
    const propSchema = fieldSchema.properties[key];
    if (propSchema !== undefined) {
      record[key] = defaultValueForFieldSchema(propSchema, `${fieldName}.${key}`);
    }
  }
  return record;
}

function defaultValueForFieldSchema(fieldSchema: FieldSchema, fieldName: string): Fields[string] {
  if (typeof fieldSchema === "string") {
    return PRIMITIVE_DEFAULTS[fieldSchema] ?? null;
  }
  switch (fieldSchema.kind) {
    case "nullable":
      return null;
    case "literal":
      return fieldSchema.value;
    case "array":
      return [];
    case "object":
      return defaultObjectValue(fieldSchema, fieldName);
    case "union": {
      const [firstVariant] = fieldSchema.variants;
      if (firstVariant === undefined) {
        throw new Error(`Organism branchOutcomeShape field "${fieldName}" has an empty union`);
      }
      return defaultValueForFieldSchema(firstVariant, fieldName);
    }
    default:
      throw new Error(
        `Organism branchOutcomeShape ref field "${fieldName}" requires an explicit initial value in extraInitial`,
      );
  }
}

function validateExplicitRoleReads(
  inputShape: Shape,
  initial: Fields,
  options: { readonly roleLabel: string; readonly explicitReads: Readonly<Record<string, string>> },
): void {
  const { roleLabel, explicitReads } = options;
  for (const [param, stateKey] of Object.entries(explicitReads)) {
    if (!Object.hasOwn(inputShape, param)) {
      throw new Error(`Organism role "${roleLabel}" maps undeclared input field "${param}"`);
    }
    if (!Object.hasOwn(initial, stateKey)) {
      throw new Error(`Organism role "${roleLabel}" maps input "${param}" to missing state "${stateKey}"`);
    }
  }
}

function roleMappingOptions(role: ResolvedRoleAction): RoleInputMappingOptions {
  return {
    actionKey: role.actionKey,
    ...(role.reads !== undefined && { reads: role.reads }),
  };
}

function resolveStateKeyForParam(
  param: string,
  initial: Fields,
  explicitReads: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const explicitKey = explicitReads?.[param];
  if (explicitKey !== undefined) {
    return explicitKey;
  }
  if (Object.hasOwn(initial, param)) {
    return param;
  }
  return STATE_FIELD_ALIASES[param];
}

function assertCompatibleStateRead(
  fieldSchema: FieldSchema,
  stateSample: Fields[string] | undefined,
  options: { readonly roleLabel: string; readonly param: string; readonly mappedStateKey: string },
): void {
  if (typeof fieldSchema !== "string" || fieldSchema === "null" || typeof stateSample === fieldSchema) {
    return;
  }
  const expectedType: string = fieldSchema;
  throw new Error(
    `Organism role "${options.roleLabel}" input "${options.param}" expects "${expectedType}" but state "${options.mappedStateKey}" is "${typeof stateSample}"`,
  );
}

function mapInputReadsAndLiterals(
  inputShape: Shape,
  initial: Fields,
  options?: RoleInputMappingOptions,
): {
  readonly reads: Readonly<Record<string, string>>;
  readonly payload: Readonly<Record<string, Expr>>;
  readonly stateKeys: readonly string[];
} {
  const roleLabel = options?.actionKey ?? "role action";
  const explicitReads = options?.reads;
  if (explicitReads !== undefined) {
    validateExplicitRoleReads(inputShape, initial, { roleLabel, explicitReads });
  }
  const reads: Record<string, string> = {};
  const payload: Record<string, Expr> = {};
  const stateKeys = new Set<string>();
  for (const [param, fieldSchema] of Object.entries(inputShape)) {
    const mappedStateKey = resolveStateKeyForParam(param, initial, explicitReads);
    if (mappedStateKey !== undefined && Object.hasOwn(initial, mappedStateKey)) {
      assertCompatibleStateRead(fieldSchema, initial[mappedStateKey], {
        roleLabel,
        param,
        mappedStateKey,
      });
      reads[param] = mappedStateKey;
      stateKeys.add(mappedStateKey);
    } else if (typeof fieldSchema !== "string" && fieldSchema.kind === "nullable") {
      payload[param] = expr.lit(null);
    } else {
      throw new Error(`Organism role "${roleLabel}" declares unmapped required input field "${param}"`);
    }
  }
  return { reads, payload, stateKeys: [...stateKeys] };
}

function buildBranchDoneReducer(branchOutcomeShape: Shape, initial: Fields): Reducer {
  const patch: Record<string, string> = { lastChild: "child" };
  const compute: Record<string, Expr> = {};
  if (Object.hasOwn(initial, "child")) {
    patch.child = "child";
  }
  for (const [field, fieldSchema] of Object.entries(branchOutcomeShape)) {
    if (field !== "child") {
      if (typeof fieldSchema !== "string" && fieldSchema.kind === "nullable") {
        compute[field] = expr.event(field);
      } else {
        patch[field] = field;
      }
    }
  }
  if (Object.keys(compute).length > 0) {
    return reduce({ id: "record-branch-done", when: "branchDone" }, patch, { compute });
  }
  return reduce({ id: "record-branch-done", when: "branchDone" }, patch);
}

function combineReducerPair(existing: Reducer, custom: Reducer): Reducer {
  const nextPatch: Record<string, string> = { ...existing.patch, ...custom.patch };
  for (const computedKey of Object.keys(custom.compute ?? {})) {
    delete nextPatch[computedKey];
  }
  const combinedCompute: Record<string, Expr> = { ...existing.compute, ...custom.compute };
  return {
    id: existing.id,
    when: existing.when,
    patch: nextPatch,
    ...(Object.keys(combinedCompute).length > 0 && { compute: combinedCompute }),
  };
}

function mergeOrganismReducers(builtIn: readonly Reducer[], extra?: readonly Reducer[]): readonly Reducer[] {
  if (extra === undefined || extra.length === 0) {
    return builtIn;
  }
  const merged = [...builtIn];
  const builtInIndexByWhen = new Map<string, number>(
    builtIn.map((entry, index): [string, number] => [entry.when, index]),
  );
  for (const custom of extra) {
    const existingIndex = builtInIndexByWhen.get(custom.when);
    let existing: Reducer | undefined;
    if (existingIndex !== undefined) {
      existing = merged[existingIndex];
    }
    if (existingIndex === undefined || existing === undefined) {
      merged.push(custom);
    } else {
      merged[existingIndex] = combineReducerPair(existing, custom);
    }
  }
  return merged;
}

export type { ResolvedRoleAction, RoleInputMappingOptions };
export {
  buildBranchDoneReducer,
  defaultValueForFieldSchema,
  mapInputReadsAndLiterals,
  mergeOrganismReducers,
  resolveBranchOutcomeShape,
  roleMappingOptions,
};
