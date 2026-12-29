import { isFields } from "@seatd/pipe-plan/profile-fields";
import type { PipeSlotValues } from "./pipe-inbox.types.ts";

/* The slots of a line's template: string values that are exactly `{text}`, `{uuid}`, `{request}` or `{toolUse}`. */

const TEXT_SLOT = "{text}";
const UUID_SLOT = "{uuid}";
const REQUEST_SLOT = "{request}";
const TOOL_USE_SLOT = "{toolUse}";
const SLOTS = [TEXT_SLOT, UUID_SLOT, REQUEST_SLOT, TOOL_USE_SLOT] as const;

type Slot = (typeof SLOTS)[number];

function slotCount(raw: unknown, slot: Slot): number {
  if (raw === slot) {
    return 1;
  }
  if (Array.isArray(raw)) {
    return raw.reduce((count: number, member: unknown) => count + slotCount(member, slot), 0);
  }
  if (isFields(raw)) {
    return Object.values(raw).reduce((count: number, member: unknown) => count + slotCount(member, slot), 0);
  }
  return 0;
}

function slotValue(raw: string, values: PipeSlotValues): string {
  switch (raw) {
    case TEXT_SLOT:
      return values.text ?? raw;
    case UUID_SLOT:
      return values.uuid ?? raw;
    case REQUEST_SLOT:
      return values.request ?? raw;
    case TOOL_USE_SLOT:
      return values.toolUse ?? raw;
    default:
      return raw;
  }
}

/** The template with its slots filled; a slot no value is given for stays as it is. */
function filled(raw: unknown, values: PipeSlotValues): unknown {
  if (typeof raw === "string") {
    return slotValue(raw, values);
  }
  if (Array.isArray(raw)) {
    return raw.map((member: unknown) => filled(member, values));
  }
  if (isFields(raw)) {
    return Object.fromEntries(Object.entries(raw).map(([key, member]) => [key, filled(member, values)]));
  }
  return raw;
}

export type { Slot };
export { filled, REQUEST_SLOT, SLOTS, slotCount, TEXT_SLOT, TOOL_USE_SLOT, UUID_SLOT };
