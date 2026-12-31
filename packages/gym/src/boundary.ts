import type { CleanupIntent, Controller, ControllerIntent, Expr, Reducer } from "@seatd/program/program";

interface BoundaryContext {
  readonly proofEvent: string;
  readonly sealedFields: ReadonlySet<string>;
  readonly sealedActions: readonly string[];
  readonly ruleId: string;
  readonly when: string;
}

function checkExprNodeSealed(node: unknown, sealedFields: ReadonlySet<string>, label: string): void {
  if (typeof node !== "object" || node === null) {
    return;
  }
  if (Array.isArray(node)) {
    for (const subNode of node) {
      checkExprNodeSealed(subNode, sealedFields, label);
    }
    return;
  }
  if (
    "op" in node &&
    (node.op === "state" || node.op === "event") &&
    "path" in node &&
    Array.isArray(node.path)
  ) {
    const [root] = node.path;
    if (typeof root === "string" && sealedFields.has(root)) {
      throw new Error(`${label} cannot read sealed field: ${root}`);
    }
  }
  for (const child of Object.values(node)) {
    checkExprNodeSealed(child, sealedFields, label);
  }
}

function checkExprSealed(expression: Expr | undefined, ctx: BoundaryContext): void {
  if (expression === undefined) {
    return;
  }
  checkExprNodeSealed(expression, ctx.sealedFields, `Participant rule ${ctx.ruleId}`);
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
    if (findSealedActionCollision([cleanup.action], ctx.sealedActions) !== undefined) {
      throw new Error(`Participant rule ${ctx.ruleId} cannot invoke sealed action: ${cleanup.action}`);
    }
    checkReadMap(cleanup.reads, cleanup.payload, ctx);
    checkReadMap(cleanup.lateReads, undefined, ctx);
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
    if (findSealedActionCollision([intent.action], ctx.sealedActions) !== undefined) {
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
  for (const rule of rules) {
    checkIntentBoundary(rule.intent, {
      proofEvent: options.proofEvent,
      sealedFields,
      sealedActions: options.sealedActions,
      ruleId: rule.id,
      when: rule.when,
    });
  }
}

function checkSingleParticipantReducer(
  reducer: Reducer,
  options: { readonly sealed: ReadonlySet<string>; readonly reserved: ReadonlySet<string> },
): void {
  const label = `Participant reducer ${reducer.id}`;
  const writtenKeys = [...Object.keys(reducer.patch), ...Object.keys(reducer.compute ?? {})];
  for (const targetKey of writtenKeys) {
    if (options.reserved.has(targetKey)) {
      throw new Error(`${label} cannot overwrite harness fence field: ${targetKey}`);
    }
    if (options.sealed.has(targetKey)) {
      throw new Error(`${label} cannot write sealed field: ${targetKey}`);
    }
  }
  for (const sourceKey of Object.values(reducer.patch)) {
    if (options.sealed.has(sourceKey)) {
      throw new Error(`${label} cannot read sealed field: ${sourceKey}`);
    }
  }
  for (const computeExpr of Object.values(reducer.compute ?? {})) {
    checkExprNodeSealed(computeExpr, options.sealed, label);
  }
}

function assertParticipantReducersBoundary(
  reducers: readonly Reducer[],
  options: {
    readonly sealedFields: readonly string[];
    readonly reservedStateKeys: readonly string[];
  },
): void {
  const sealed = new Set(options.sealedFields);
  const reserved = new Set(options.reservedStateKeys);
  for (const reducer of reducers) {
    checkSingleParticipantReducer(reducer, { sealed, reserved });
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

export { assertParticipantBoundary, assertParticipantReducersBoundary, findSealedActionCollision };
