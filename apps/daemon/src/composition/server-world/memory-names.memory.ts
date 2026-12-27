import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseRoleName, type RoleName } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";

export function seatNameOf(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`memory: ${raw} is not a canonical seat name`);
  }
  return parsed.value;
}

export function roleNameOf(raw: string): RoleName {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`memory: ${raw} is not a role name`);
  }
  return parsed.value;
}

export function absolutePathOf(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`memory: ${raw} is not an absolute path`);
  }
  return parsed.value;
}
