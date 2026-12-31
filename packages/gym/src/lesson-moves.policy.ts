import type { FieldSchema, Fields, Policy, Shape } from "@seatd/program/program";
import type { LessonConfig, ParticipantMoveMap, ParticipantMoves, ParticipantRole } from "./gym.types.ts";
import { type AutoParticipantContext, RESERVED_HARNESS_STATE_KEYS } from "./lesson-state.policy.ts";

function participantDeclaredPolicies(participant: ParticipantRole): readonly Policy[] {
  if (participant.policies !== undefined) {
    return participant.policies;
  }
  if (participant.policy !== undefined) {
    return [participant.policy];
  }
  return [];
}

function isStringArrayMoves(moves: ParticipantMoves): moves is readonly string[] {
  return Array.isArray(moves);
}

function inferFieldSchemaFromValue(sample: Fields[string]): "string" | "number" | "boolean" | undefined {
  if (typeof sample === "string") {
    return "string";
  }
  if (typeof sample === "number") {
    return "number";
  }
  if (typeof sample === "boolean") {
    return "boolean";
  }
  return undefined;
}

function singleCustomStepKey(stepShape: Shape): string | undefined {
  const customKeys = Object.keys(stepShape).filter((key) => !RESERVED_HARNESS_STATE_KEYS.has(key));
  if (customKeys.length === 1) {
    return customKeys[0];
  }
  return undefined;
}

function resolvePolicyExtraStepInput(config: LessonConfig): Shape {
  const { environment: env } = config;
  const stepBare = env.world.stepAction ?? "step";
  const moves = config.moves ?? env.participant.moves;
  if (
    env.world.operations?.[stepBare] !== undefined ||
    participantDeclaredPolicies(env.participant).length === 0 ||
    moves === undefined
  ) {
    return {};
  }
  const declaredStepInput = config.schema?.stepInput ?? {};
  if (isStringArrayMoves(moves)) {
    const moveField =
      config.moveField ?? env.participant.moveField ?? singleCustomStepKey(declaredStepInput) ?? "move";
    if (Object.hasOwn(declaredStepInput, moveField)) {
      return {};
    }
    return { [moveField]: "string" };
  }
  const inferred: Record<string, FieldSchema> = {};
  const [firstMove] = Object.values(moves);
  for (const [fieldKey, sample] of Object.entries(firstMove ?? {})) {
    const schema = inferFieldSchemaFromValue(sample);
    if (!Object.hasOwn(declaredStepInput, fieldKey) && schema !== undefined) {
      inferred[fieldKey] = schema;
    }
  }
  return inferred;
}

function extractLiteralUnionStrings(fieldSchema: FieldSchema): readonly string[] | undefined {
  if (typeof fieldSchema === "string" || fieldSchema.kind !== "union") {
    return undefined;
  }
  const literals: string[] = [];
  for (const variant of fieldSchema.variants) {
    if (
      typeof variant === "string" ||
      variant.kind !== "literal" ||
      typeof variant.value !== "string" ||
      variant.value.length === 0
    ) {
      return undefined;
    }
    literals.push(variant.value);
  }
  if (literals.length < 2) {
    return undefined;
  }
  return literals;
}

function deriveMovesFromStepInput(stepInput: Shape): ParticipantMoveMap | undefined {
  for (const [fieldKey, fieldSchema] of Object.entries(stepInput)) {
    if (!RESERVED_HARNESS_STATE_KEYS.has(fieldKey)) {
      if (fieldSchema === "boolean") {
        return { yes: { [fieldKey]: true }, no: { [fieldKey]: false } };
      }
      const literals = extractLiteralUnionStrings(fieldSchema);
      if (literals !== undefined) {
        return Object.fromEntries(literals.map((move): [string, Fields] => [move, { [fieldKey]: move }]));
      }
    }
  }
  return undefined;
}

function normalizeExplicitMoves(
  rawMoves: ParticipantMoves,
  participantId: string,
  options: { readonly moveField: string },
): ParticipantMoveMap {
  if (isStringArrayMoves(rawMoves)) {
    if (rawMoves.length < 2 || new Set(rawMoves).size !== rawMoves.length) {
      throw new Error(`Policy participant "${participantId}" requires at least 2 distinct moves`);
    }
    return Object.fromEntries(
      rawMoves.map((move): [string, Fields] => [move, { [options.moveField]: move }]),
    );
  }
  if (Object.keys(rawMoves).length < 2) {
    throw new Error(`Policy participant "${participantId}" requires at least 2 distinct moves`);
  }
  return rawMoves;
}

function resolveMoveMap(
  config: LessonConfig,
  ctx: AutoParticipantContext,
  options: { readonly ruleLabel: string },
): ParticipantMoveMap {
  const { participant } = config.environment;
  const rawMoves = config.moves ?? participant.moves;
  if (rawMoves !== undefined) {
    const moveField =
      config.moveField ?? participant.moveField ?? singleCustomStepKey(ctx.stepInput) ?? "move";
    return normalizeExplicitMoves(rawMoves, participant.id, { moveField });
  }
  const derived = deriveMovesFromStepInput(ctx.stepInput);
  if (derived !== undefined) {
    return derived;
  }
  throw new Error(
    `Policy participant "${participant.id}" requires moves (or a union/boolean stepInput field or participantRules) for rule "${options.ruleLabel}"`,
  );
}

export { participantDeclaredPolicies, resolveMoveMap, resolvePolicyExtraStepInput };
