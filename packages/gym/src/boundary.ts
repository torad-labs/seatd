import type { CleanupIntent, Controller, ControllerIntent, Expr } from "@seatd/program/program";

interface BoundaryContext {
  readonly proofEvent: string;
  readonly sealedFields: ReadonlySet<string>;
  readonly sealedActions: ReadonlySet<string>;
  readonly ruleId: string;
  readonly when: string;
}

function checkExprSealed(expression: Expr | undefined, ctx: BoundaryContext): void {
  if (expression === undefined) {
    return;
  }
  if (expression.op === "state") {
    const [root] = expression.path;
    if (root !== undefined && ctx.sealedFields.has(root)) {
      throw new Error(`Participant rule ${ctx.ruleId} cannot read sealed field: ${root}`);
    }
    return;
  }
  if (expression.op === "and" || expression.op === "or") {
    for (const arg of expression.args) {
      checkExprSealed(arg, ctx);
    }
    return;
  }
  if (expression.op === "not") {
    checkExprSealed(expression.arg, ctx);
    return;
  }
  if (expression.op === "if") {
    checkExprSealed(expression.cond, ctx);
    checkExprSealed(expression.whenTrue, ctx);
    checkExprSealed(expression.whenFalse, ctx);
    return;
  }
  checkCompoundExprSealed(expression, ctx);
}

function checkCompoundExprSealed(expression: Expr, ctx: BoundaryContext): void {
  switch (expression.op) {
    case "add":
    case "sub":
    case "mul":
    case "eq":
    case "neq":
    case "gt":
    case "gte":
    case "lt":
    case "lte":
    case "concat":
      checkExprSealed(expression.left, ctx);
      checkExprSealed(expression.right, ctx);
      return;
    case "get":
      checkExprSealed(expression.target, ctx);
      if (typeof expression.key !== "string") {
        checkExprSealed(expression.key, ctx);
      }
      return;
    case "trim":
    case "integer":
    case "len":
      checkExprSealed(expression.target, ctx);
      return;
    case "append":
    case "includes":
      checkExprSealed(expression.list, ctx);
      checkExprSealed(expression.value, ctx);
      return;
    case "every":
    case "some":
      checkExprSealed(expression.list, ctx);
      checkExprSealed(expression.predicate, ctx);
      return;
    case "object":
      for (const fieldExpr of Object.values(expression.fields)) {
        checkExprSealed(fieldExpr, ctx);
      }
      return;
    case "array":
      for (const element of expression.elements) {
        checkExprSealed(element, ctx);
      }
      return;
    default:
      return;
  }
}

function checkReadMap(
  reads: Readonly<Record<string, string>> | undefined,
  payload: Readonly<Record<string, Expr>> | undefined,
  ctx: BoundaryContext,
): void {
  for (const readKey of Object.values(reads ?? {})) {
    if (ctx.sealedFields.has(readKey)) {
      throw new Error(`Participant rule ${ctx.ruleId} cannot read sealed field: ${readKey}`);
    }
  }
  for (const fieldExpr of Object.values(payload ?? {})) {
    checkExprSealed(fieldExpr, ctx);
  }
}

function checkCleanups(cleanups: readonly CleanupIntent[] | undefined, ctx: BoundaryContext): void {
  for (const cleanup of cleanups ?? []) {
    if (ctx.sealedActions.has(cleanup.action)) {
      throw new Error(`Participant rule ${ctx.ruleId} cannot invoke sealed action: ${cleanup.action}`);
    }
    checkReadMap(cleanup.reads, cleanup.payload, ctx);
  }
}

function checkChooseBoundary(
  intent: Extract<ControllerIntent, { kind: "choose" }>,
  ctx: BoundaryContext,
): void {
  if ("options" in intent) {
    for (const field of intent.context) {
      if (ctx.sealedFields.has(field)) {
        throw new Error(`Participant rule ${ctx.ruleId} cannot read sealed field: ${field}`);
      }
    }
    for (const optionIntent of Object.values(intent.options)) {
      checkIntentBoundary(optionIntent, ctx);
    }
    return;
  }
  if (ctx.sealedFields.has(intent.field)) {
    throw new Error(`Participant rule ${ctx.ruleId} cannot read sealed field: ${intent.field}`);
  }
  checkIntentBoundary(intent.yes, ctx);
  checkIntentBoundary(intent.no, ctx);
}

function checkIntentBoundary(intent: ControllerIntent, ctx: BoundaryContext): void {
  if (intent.kind === "stop") {
    const isSuccess = intent.disposition === "success" || intent.disposition === "graduated";
    if (isSuccess && ctx.when !== ctx.proofEvent) {
      throw new Error(`Participant rule ${ctx.ruleId} cannot self-certify completion on ${ctx.when}`);
    }
    checkExprSealed(intent.evidence, ctx);
    return;
  }
  if (intent.kind === "match") {
    for (const branch of intent.branches) {
      checkExprSealed(branch.guard, ctx);
      checkIntentBoundary(branch.intent, ctx);
    }
    return;
  }
  if (intent.kind === "choose") {
    checkChooseBoundary(intent, ctx);
    return;
  }
  checkActionIntentBoundary(intent, ctx);
}

function checkActionIntentBoundary(
  intent: Exclude<ControllerIntent, { kind: "stop" | "match" | "choose" }>,
  ctx: BoundaryContext,
): void {
  if (intent.kind === "awakeable") {
    checkCleanups(intent.onExit, ctx);
    checkIntentBoundary(intent.onExpire, ctx);
    return;
  }
  if (intent.kind === "request") {
    if (intent.reply) {
      checkIntentBoundary(intent.reply.wake, ctx);
    }
    if (ctx.sealedActions.has(intent.action)) {
      throw new Error(`Participant rule ${ctx.ruleId} cannot invoke sealed action: ${intent.action}`);
    }
    checkReadMap(intent.reads, intent.payload, ctx);
    checkCleanups(intent.onExit, ctx);
    return;
  }
  checkReadMap(intent.reads, intent.payload, ctx);
  checkCleanups(intent.onExit, ctx);
}

/** Recursively enforce that participant rules cannot self-certify or read/invoke sealed examiner ports. */
function assertParticipantBoundary(
  rules: readonly Controller[],
  options: {
    readonly proofEvent: string;
    readonly sealedFields: readonly string[];
    readonly sealedActions: readonly string[];
  },
): void {
  const sealedFields = new Set(options.sealedFields);
  const sealedActions = new Set(options.sealedActions);
  for (const rule of rules) {
    checkIntentBoundary(rule.intent, {
      proofEvent: options.proofEvent,
      sealedFields,
      sealedActions,
      ruleId: rule.id,
      when: rule.when,
    });
  }
}

function bareAction(action: string): string {
  const dot = action.indexOf(".");
  if (dot >= 0) {
    return action.slice(dot + 1);
  }
  return action;
}

function findSealedActionCollision(
  actions: readonly string[],
  sealedActions: readonly string[],
): string | undefined {
  const sealed = new Set<string>();
  for (const entry of sealedActions) {
    sealed.add(entry);
    sealed.add(bareAction(entry));
  }
  return actions.find((action) => sealed.has(action) || sealed.has(bareAction(action)));
}

export { assertParticipantBoundary, findSealedActionCollision };
