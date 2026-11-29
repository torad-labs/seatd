import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";

/** A verb that takes nothing. */
export type NoArguments = Readonly<Record<never, never>>;

export interface SeatArguments {
  readonly seat: string;
}

export function parseSeatOnly(args: JsonObject | undefined): ParseResult<SeatArguments> {
  const seat = requireStringField(argumentsOf(args), "seat");
  if (!seat.ok) {
    return seat;
  }
  return ok({ seat: seat.value });
}

export function parseNothing(): ParseResult<NoArguments> {
  return ok({});
}
