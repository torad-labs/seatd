import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";

/** The connection challenge scopes the counter. A retry on another socket needs a new proof. */
export function launcherContext(
  challenge: string,
  { serial, verb, args }: { readonly serial: number; readonly verb: string; readonly args: JsonObject },
): string {
  return JSON.stringify(["launcher-v1", challenge, serial, verb, args]);
}

export function adoptionOf(args: JsonObject): JsonObject | undefined {
  if (isJsonObjectValue(args.adopt)) {
    return args.adopt;
  }
  return undefined;
}
