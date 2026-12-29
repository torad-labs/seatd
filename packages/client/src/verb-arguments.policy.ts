import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { DeclareRequest, StartRequest } from "./seatd-client.types.ts";

/** Omit absent fields before encoding a verb. */
export function argsOf(given: Readonly<Record<string, JsonValue | undefined>>): JsonObject {
  return Object.fromEntries(
    Object.entries(given).filter((entry): entry is [string, JsonValue] => entry[1] !== undefined),
  );
}

/** The fields a declaration and a start both send: the seat, what it runs and where, its group and its work label. */
export function launchFieldsOf(
  request: DeclareRequest | StartRequest,
): Readonly<Record<string, JsonValue | undefined>> {
  return {
    seat: request.seat,
    provider: request.provider,
    workDir: request.workDir,
    model: request.model,
    effort: request.effort,
    extraArgs: request.extraArgs,
    argv: request.argv,
    env: request.env,
    group: request.group,
    work: request.work,
    clearWork: request.shouldClearWork,
  };
}
