import { validateExpr } from "@seatd/program/expr";
import type { Expr } from "@seatd/program/program";
import type {
  ReviewPathInput,
  ReviewPathListInput,
  TrainingReviewConfig,
  TrainingReviewRulesOptions,
} from "./review.types.ts";
import { isRecord } from "./review-envelope.policy.ts";

function isReviewExpr(candidate: unknown): candidate is Expr {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    !Array.isArray(candidate) &&
    "op" in candidate &&
    typeof candidate.op === "string"
  );
}

function assertStaticAbsolutePath(rawPath: string, errorMessage: string): void {
  if (rawPath.trim().length === 0 || !rawPath.startsWith("/") || rawPath.includes("\0")) {
    throw new Error(errorMessage);
  }
}

function validateLiteralPathArray(elements: readonly unknown[], errorPrefix: string): void {
  for (const elem of elements) {
    if (typeof elem !== "string") {
      throw new Error(`${errorPrefix}, got non-string literal`);
    }
    assertStaticAbsolutePath(elem, `${errorPrefix}, got '${elem}'`);
  }
}

function validatePathExpr(expression: Expr, errorPrefix: string): void {
  validateExpr(expression);
  if (expression.op !== "lit") {
    return;
  }
  const literalValue = expression.value;
  if (typeof literalValue === "string") {
    const textValue: string = literalValue;
    assertStaticAbsolutePath(textValue, `${errorPrefix}, got '${textValue}'`);
    return;
  }
  if (Array.isArray(literalValue)) {
    validateLiteralPathArray(literalValue, errorPrefix);
    return;
  }
  throw new Error(`${errorPrefix}, got non-path literal`);
}

function toReviewPathEntries(input: ReviewPathListInput | undefined): readonly (string | Expr)[] {
  if (input === undefined) {
    return [];
  }
  if (typeof input === "string" || isReviewExpr(input)) {
    return [input];
  }
  return input;
}

function splitReviewPathList(input: ReviewPathListInput | undefined): {
  readonly staticPaths: readonly string[];
  readonly dynamicExprs: readonly Expr[];
} {
  const staticPaths: string[] = [];
  const dynamicExprs: Expr[] = [];
  for (const entry of toReviewPathEntries(input)) {
    if (typeof entry === "string") {
      assertStaticAbsolutePath(
        entry,
        `trainingReview requires absolute paths without NUL bytes, got '${entry}'`,
      );
      staticPaths.push(entry);
    } else {
      validatePathExpr(entry, "trainingReview requires absolute paths without NUL bytes");
      dynamicExprs.push(entry);
    }
  }
  return { staticPaths, dynamicExprs };
}

function recordStateRootKey(node: Record<string, unknown>, target: Set<string>): boolean {
  if (node.op === "lit") {
    return true;
  }
  if (node.op === "state" && Array.isArray(node.path)) {
    const [rootKey] = node.path;
    if (typeof rootKey === "string" && rootKey.length > 0) {
      target.add(rootKey);
    }
  }
  return false;
}

function collectExprStateKeys(node: unknown, target: Set<string>): void {
  if (Array.isArray(node)) {
    for (const element of node) {
      collectExprStateKeys(element, target);
    }
    return;
  }
  if (!isRecord(node)) {
    return;
  }
  if ("op" in node && recordStateRootKey(node, target)) {
    return;
  }
  for (const child of Object.values(node)) {
    collectExprStateKeys(child, target);
  }
}

function normalizeDefaultList(rawDefault: string | readonly string[] | undefined): readonly string[] {
  if (rawDefault === undefined) {
    return [];
  }
  if (typeof rawDefault === "string") {
    if (rawDefault.length === 0) {
      return [];
    }
    assertStaticAbsolutePath(
      rawDefault,
      `trainingReview requires absolute paths without NUL bytes, got '${rawDefault}'`,
    );
    return [rawDefault];
  }
  for (const entry of rawDefault) {
    assertStaticAbsolutePath(
      entry,
      `trainingReview requires absolute paths without NUL bytes, got '${entry}'`,
    );
  }
  return [...rawDefault];
}

function pickExplicitCwd(
  config: TrainingReviewConfig,
  options: TrainingReviewRulesOptions,
): ReviewPathInput | undefined {
  if (options.payload?.cwd !== undefined) {
    return options.payload.cwd;
  }
  if (options.cwd !== undefined) {
    return options.cwd;
  }
  if (isReviewExpr(config.cwd)) {
    return config.cwd;
  }
  return undefined;
}

function assignCwdRequestArg(
  config: TrainingReviewConfig,
  options: TrainingReviewRulesOptions,
  target: {
    readonly reads: Record<string, string>;
    readonly payload: Record<string, Expr>;
    readonly stateKeys: Set<string>;
  },
): boolean {
  const readKey = options.reads?.cwd;
  if (readKey !== undefined && readKey.length > 0) {
    target.reads.cwd = readKey;
    target.stateKeys.add(readKey);
    return true;
  }
  const explicitCwd = pickExplicitCwd(config, options);
  if (explicitCwd !== undefined) {
    if (typeof explicitCwd === "string") {
      assertStaticAbsolutePath(explicitCwd, "trainingReview requires an absolute cwd");
      target.payload.cwd = { op: "lit", value: explicitCwd };
    } else {
      validatePathExpr(explicitCwd, "trainingReview requires an absolute cwd");
      collectExprStateKeys(explicitCwd, target.stateKeys);
      target.payload.cwd = explicitCwd;
    }
    return true;
  }
  const defaultCwd = options.defaults?.cwd;
  if (defaultCwd !== undefined && defaultCwd.length > 0) {
    assertStaticAbsolutePath(defaultCwd, "trainingReview requires an absolute cwd");
    target.payload.cwd = { op: "lit", value: defaultCwd };
    return true;
  }
  target.payload.cwd = { op: "lit", value: "" };
  return typeof config.cwd === "string" && config.cwd.length > 0;
}

function buildPayloadListExpr(
  entries: readonly (string | Expr)[],
  defaultEntries: readonly string[],
  options: { readonly stateKeys: Set<string> },
): Expr {
  if (entries.length === 0) {
    return { op: "lit", value: [...defaultEntries] };
  }
  if (entries.length === 1 && defaultEntries.length === 0) {
    const [only] = entries;
    if (only !== undefined && isReviewExpr(only)) {
      collectExprStateKeys(only, options.stateKeys);
      return only;
    }
  }
  const elements: Expr[] = defaultEntries.map((entry): Expr => ({ op: "lit", value: entry }));
  for (const entry of entries) {
    if (typeof entry === "string") {
      elements.push({ op: "lit", value: entry });
    } else {
      collectExprStateKeys(entry, options.stateKeys);
      elements.push(entry);
    }
  }
  return { op: "array", elements };
}

function assignPathListRequestArg(
  key: "sealedPaths" | "readOnlyFrom",
  config: TrainingReviewConfig,
  options: {
    readonly rulesOptions: TrainingReviewRulesOptions;
    readonly reads: Record<string, string>;
    readonly payload: Record<string, Expr>;
    readonly stateKeys: Set<string>;
  },
): boolean {
  const { rulesOptions } = options;
  const configParts = splitReviewPathList(config[key]);
  const optionParts = splitReviewPathList(rulesOptions[key]);
  const readKey = rulesOptions.reads?.[key];
  if (readKey !== undefined && readKey.length > 0) {
    options.reads[key] = readKey;
    options.stateKeys.add(readKey);
    return true;
  }
  const payloadExpr = rulesOptions.payload?.[key];
  if (payloadExpr !== undefined) {
    validatePathExpr(payloadExpr, "trainingReview requires absolute paths without NUL bytes");
    const combinedEntries: readonly (string | Expr)[] = [
      ...configParts.dynamicExprs,
      ...optionParts.staticPaths,
      ...optionParts.dynamicExprs,
      payloadExpr,
    ];
    options.payload[key] = buildPayloadListExpr(combinedEntries, [], { stateKeys: options.stateKeys });
    return true;
  }
  const defaultList = normalizeDefaultList(rulesOptions.defaults?.[key]);
  const runtimeEntries: readonly (string | Expr)[] = [
    ...configParts.dynamicExprs,
    ...optionParts.staticPaths,
    ...optionParts.dynamicExprs,
  ];
  options.payload[key] = buildPayloadListExpr(runtimeEntries, defaultList, { stateKeys: options.stateKeys });
  return configParts.staticPaths.length > 0 || runtimeEntries.length > 0 || defaultList.length > 0;
}

export {
  assertStaticAbsolutePath,
  assignCwdRequestArg,
  assignPathListRequestArg,
  collectExprStateKeys,
  isReviewExpr,
  splitReviewPathList,
  toReviewPathEntries,
  validatePathExpr,
};
