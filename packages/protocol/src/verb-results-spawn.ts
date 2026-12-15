import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireNumber, requireString, stringOrUndefined } from "./result-field-readers.ts";
import { isSeatEpisodeId } from "./seat-episode-id.ts";

/** One key a running extension appended to a reply, with its value as the daemon sent it. */
export type ExtensionField = readonly [key: string, value: JsonValue];

export interface SpawnResult {
  readonly seat: string;
  readonly pid: number;
  readonly token: string;
  /**
   * The run this launch started, as `seat_<episode>`: the id `result --episode`, `killEpisode` and the seat's own
   * Done name it by. Absent from a daemon older than `seat-done`, and from a launch that started no recorded run.
   */
  readonly episode?: string | undefined;
  /**
   * The fields a running extension appended to the reply after the core's, as key and value as sent,
   * in the reply's order, and nothing when no extension is on. The core reads none of them, so a
   * value it does not expect is the extension's client's to refuse (17-evaluation-layer.md section
   * 6.4).
   */
  readonly extensionFields: readonly ExtensionField[];
}

/** The keys `spawn`'s reply carries for the core. Every other key is an extension's. */
export const SPAWN_RESULT_KEYS: readonly string[] = Object.freeze(["seat", "pid", "token", "episode"]);

/** The run a launch reply names, when it names one as a `seat_<episode>` id; anything else is no run. */
export function launchedEpisodeOf(result: JsonObject): string | undefined {
  const episode = stringOrUndefined(result, "episode");
  if (!isSeatEpisodeId(episode)) {
    return undefined;
  }
  return episode;
}

/**
 * The fields a running extension appended to a spawn or start reply, in the reply's order: every key
 * the core does not send, with its value as sent. The core judges none of them, so a newer daemon's
 * field never fails this reader, and the extension's client refuses a value it cannot read
 * (17-evaluation-layer.md section 6.4).
 */
export function extensionFieldsOf(
  result: JsonObject,
  coreKeys: readonly string[],
): readonly ExtensionField[] {
  return Object.entries(result).flatMap(([key, value]) => {
    if (coreKeys.includes(key)) {
      return [];
    }
    return [[key, value] as const];
  });
}

export function readSpawnResult(result: JsonValue): ParseResult<SpawnResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const pid = requireNumber(shape.value, "pid");
  if (!pid.ok) {
    return pid;
  }
  const token = requireString(shape.value, "token");
  if (!token.ok) {
    return token;
  }
  return ok({
    seat: seat.value,
    pid: pid.value,
    token: token.value,
    episode: launchedEpisodeOf(shape.value),
    extensionFields: extensionFieldsOf(shape.value, SPAWN_RESULT_KEYS),
  });
}
