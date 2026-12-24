import { describe, expect, test } from "bun:test";
import { formatPrincipal, hasHostRights, parsePrincipal, parseRoleName } from "./principal.ts";

// The principal strings tokens map to, from legacy server/auth/PrincipalGuard.kt:63-93, with the
// fixed gym and orchestrator kinds replaced by configured roles (17-evaluation-layer.md section 2).
const rows: readonly { readonly name: string; readonly raw: string; readonly expected: unknown }[] = [
  { name: "host", raw: "host", expected: { ok: true, value: { kind: "host" } } },
  { name: "the gym role", raw: "gym", expected: { ok: true, value: { kind: "role", role: "gym" } } },
  {
    name: "the orchestrator role",
    raw: "orchestrator",
    expected: { ok: true, value: { kind: "role", role: "orchestrator" } },
  },
  {
    name: "any word a role could be named",
    raw: "eval-runner-2",
    expected: { ok: true, value: { kind: "role", role: "eval-runner-2" } },
  },
  { name: "a seat", raw: "seat:eli-7", expected: { ok: true, value: { kind: "seat", seat: "eli-7" } } },
  {
    name: "an attach capability",
    raw: "attach:eli-7:m1",
    expected: { ok: true, value: { kind: "attach", seat: "eli-7", mintId: "m1" } },
  },
  {
    name: "a word no role could be named",
    raw: "2nd",
    expected: { ok: false, error: { kind: "unknownPrincipal" } },
  },
  { name: "a case variant", raw: "Host", expected: { ok: false, error: { kind: "unknownPrincipal" } } },
  { name: "the bare word seat", raw: "seat", expected: { ok: false, error: { kind: "unknownPrincipal" } } },
  {
    name: "the bare word attach",
    raw: "attach",
    expected: { ok: false, error: { kind: "unknownPrincipal" } },
  },
  { name: "a seat with no name", raw: "seat:", expected: { ok: false, error: { kind: "seatNameInvalid" } } },
  {
    name: "a seat whose name breaks the label rules",
    raw: "seat:a\tb",
    expected: { ok: false, error: { kind: "seatNameInvalid" } },
  },
  {
    name: "an attach with no mint id",
    raw: "attach:eli-7",
    expected: { ok: false, error: { kind: "attachMalformed" } },
  },
  {
    name: "an attach with an empty mint id",
    raw: "attach:eli-7:",
    expected: { ok: false, error: { kind: "attachMalformed" } },
  },
  {
    name: "an attach with no seat",
    raw: "attach::m1",
    expected: { ok: false, error: { kind: "attachMalformed" } },
  },
  {
    name: "an attach whose seat breaks the label rules",
    raw: "attach:a\tb:m1",
    expected: { ok: false, error: { kind: "attachMalformed" } },
  },
  {
    name: "an attach with an extra separator",
    raw: "attach:eli-7:m1:x",
    expected: { ok: false, error: { kind: "attachMalformed" } },
  },
];

const LONGEST_ROLE_TAIL_LENGTH = 31;
const TOO_LONG_ROLE_TAIL_LENGTH = 32;
const LATIN_1_SIZE = 256;
const LETTER = /^[a-z]$/u;
const DIGIT = /^[0-9]$/u;

describe("principal", () => {
  test("canonical principal spellings retain identity; failures name the invalid component", () => {
    for (const row of rows) {
      const parsed = parsePrincipal(row.raw);
      expect<unknown>(parsed, row.name).toEqual(row.expected);
      const identity = parsed.ok && {
        raw: formatPrincipal(parsed.value),
        isUnrestricted: hasHostRights(parsed.value),
      };
      expect(identity, row.name).toEqual(
        parsed.ok && { raw: row.raw, isUnrestricted: !row.raw.startsWith("attach:") },
      );
    }
  });
});

const roleRows: readonly { readonly raw: string; readonly expected: unknown }[] = [
  { raw: "gym", expected: { ok: true, value: "gym" } },
  { raw: "a", expected: { ok: true, value: "a" } },
  {
    raw: `r${"0".repeat(LONGEST_ROLE_TAIL_LENGTH)}`,
    expected: { ok: true, value: `r${"0".repeat(LONGEST_ROLE_TAIL_LENGTH)}` },
  },
  {
    raw: `r${"0".repeat(TOO_LONG_ROLE_TAIL_LENGTH)}`,
    expected: { ok: false, error: { kind: "malformed" } },
  },
  { raw: "", expected: { ok: false, error: { kind: "malformed" } } },
  { raw: "Gym", expected: { ok: false, error: { kind: "malformed" } } },
  { raw: "-gym", expected: { ok: false, error: { kind: "malformed" } } },
  { raw: "9gym", expected: { ok: false, error: { kind: "malformed" } } },
  { raw: "gym_1", expected: { ok: false, error: { kind: "malformed" } } },
  { raw: "gym:1", expected: { ok: false, error: { kind: "malformed" } } },
  { raw: "gym/1", expected: { ok: false, error: { kind: "malformed" } } },
  { raw: "host", expected: { ok: false, error: { kind: "reserved" } } },
  { raw: "seat", expected: { ok: false, error: { kind: "reserved" } } },
  { raw: "attach", expected: { ok: false, error: { kind: "reserved" } } },
];

function roleResult(value: string, isAllowed: boolean): unknown {
  if (isAllowed) {
    return { ok: true, value };
  }
  return { ok: false, error: { kind: "malformed" } };
}

test("role names distinguish reserved names from malformed words, whatever character they start or end with", () => {
  for (const row of roleRows) {
    expect<unknown>(parseRoleName(row.raw), JSON.stringify(row.raw)).toEqual(row.expected);
  }
  for (let code = 0; code < LATIN_1_SIZE; code += 1) {
    const character = String.fromCodePoint(code);
    const first = `${character}gym`;
    const last = `gym${character}`;
    const isLetter = LETTER.test(character);
    const isTail = isLetter || DIGIT.test(character) || character === "-";
    expect<unknown>(parseRoleName(first), JSON.stringify(first)).toEqual(roleResult(first, isLetter));
    expect<unknown>(parseRoleName(last), JSON.stringify(last)).toEqual(roleResult(last, isTail));
  }
});
