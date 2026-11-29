import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { DeclareRequest, StartRequest, SubscribeOptions } from "./seatd-client.types.ts";

/** Omit absent fields before encoding a verb. */
export function argsOf(given: Readonly<Record<string, JsonValue | undefined>>): JsonObject {
  return Object.fromEntries(
    Object.entries(given).filter((entry): entry is [string, JsonValue] => entry[1] !== undefined),
  );
}

/** `true` when a subscribe asks for the detailed exit, and nothing otherwise. */
export function exitDetailArgOf(options: SubscribeOptions | undefined): true | undefined {
  if (options?.isExitDetailed === true) {
    return true;
  }
  return undefined;
}

/** What of a declaration or a start only a daemon that lists its capability reads: the group and the work label. */
export function placementOf(request: DeclareRequest | StartRequest): {
  readonly group: string | undefined;
  readonly work: string | undefined;
  readonly shouldClearWork: boolean | undefined;
} {
  return { group: request.group, work: request.work, shouldClearWork: request.shouldClearWork };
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
