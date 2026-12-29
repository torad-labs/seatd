import { type AbsolutePath, parseAbsolutePath } from "./absolute-path.ts";
import { parseRoleName, type RoleName } from "./principal.ts";
import type { Result } from "./result.ts";
import { parseScopeName, type ScopeName } from "./scope-name.ts";
import { parseSeatGroup, type SeatGroup } from "./seat-group.ts";
import { parseSeatName, type SeatName } from "./seat-name.ts";

/** What `parsed` holds, or a failed test that names the text it refused. */
function accepted<Value>(raw: string, parsed: Result<Value, unknown>): Value {
  if (!parsed.ok) {
    throw new Error(`refused ${JSON.stringify(raw)}: ${JSON.stringify(parsed.error)}`);
  }
  return parsed.value;
}

export function seatNamed(raw: string): SeatName {
  return accepted(raw, parseSeatName(raw));
}

export function groupNamed(raw: string): SeatGroup {
  return accepted(raw, parseSeatGroup(raw));
}

export function scopeNamed(raw: string): ScopeName {
  return accepted(raw, parseScopeName(raw));
}

export function roleNamed(raw: string): RoleName {
  return accepted(raw, parseRoleName(raw));
}

export function absolute(raw: string): AbsolutePath {
  return accepted(raw, parseAbsolutePath(raw));
}

/** The seat a launcher test's process runs for; only the terminal holder reads it. */
export function testOwner(): { readonly seat: SeatName; readonly token: string; readonly isShell: boolean } {
  return { seat: seatNamed("launcher-test"), token: "test-token", isShell: false };
}
