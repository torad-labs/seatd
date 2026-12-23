import { describe, expect, test } from "bun:test";
import { formatPrincipal, hasHostRights, parsePrincipal, parseRoleName } from "./principal.ts";

// The principal strings tokens map to, from legacy server/auth/PrincipalGuard.kt:63-93, with the
// fixed gym and orchestrator kinds replaced by configured roles (17-evaluation-layer.md section 2).
const LONGEST_ROLE_TAIL_LENGTH = 31;
const LATIN_1_SIZE = 256;
const LETTER = /^[a-z]$/u;
const DIGIT = /^[0-9]$/u;

describe("principal", () => {
  test("of the four credential kinds only attach lacks host rights, even for the same seat", () => {
    const credentials = ["host", "eval-runner-2", "seat:eli-7", "attach:eli-7:m1"];
    const parsed = credentials.map((raw) => {
      const result = parsePrincipal(raw);
      if (!result.ok) {
        throw new Error(`refused ${raw}`);
      }
      return result.value;
    });
    expect<unknown>(parsed).toEqual([
      { kind: "host" },
      { kind: "role", role: "eval-runner-2" },
      { kind: "seat", seat: "eli-7" },
      { kind: "attach", seat: "eli-7", mintId: "m1" },
    ]);
    expect(parsed.map(formatPrincipal)).toEqual(credentials);
    expect(parsed.filter((value) => !hasHostRights(value)).map(formatPrincipal)).toEqual(["attach:eli-7:m1"]);
  });

  test("a bare word must be an exact principal spelling or a valid role", () => {
    for (const name of ["2nd", "Host", "seat", "attach"]) {
      expect(parsePrincipal(name), name).toEqual({ ok: false, error: { kind: "unknownPrincipal" } });
    }
  });

  test("an invalid seat name fails under both seat and attach prefixes", () => {
    const invalidSeat = { ok: false, error: { kind: "seatNameInvalid" } } as const;
    const invalidAttach = { ok: false, error: { kind: "attachMalformed" } } as const;
    expect(parsePrincipal("seat:")).toEqual(invalidSeat);
    expect(parsePrincipal("attach::m1")).toEqual(invalidAttach);
    expect(parsePrincipal("seat:a\tb")).toEqual(invalidSeat);
    expect(parsePrincipal("attach:a\tb:m1")).toEqual(invalidAttach);
  });

  test("attach needs exactly one nonempty mint id", () => {
    const malformed = { ok: false, error: { kind: "attachMalformed" } } as const;
    expect(parsePrincipal("attach:eli-7")).toEqual(malformed);
    expect(parsePrincipal("attach:eli-7:")).toEqual(malformed);
    expect(parsePrincipal("attach:eli-7:m1:x")).toEqual(malformed);
  });
});

describe("role names", () => {
  test("principal prefixes and the host cannot be configured as roles", () => {
    const reserved = { ok: false, error: { kind: "reserved" } } as const;
    expect(parseRoleName("host")).toEqual(reserved);
    expect(parseRoleName("seat")).toEqual(reserved);
    expect(parseRoleName("attach")).toEqual(reserved);
  });

  test("a role has one to 32 characters inclusive", () => {
    const longest = `r${"0".repeat(LONGEST_ROLE_TAIL_LENGTH)}`;
    const malformed = { ok: false, error: { kind: "malformed" } } as const;
    expect(parseRoleName("")).toEqual(malformed);
    expect<unknown>(parseRoleName("a")).toEqual({ ok: true, value: "a" });
    expect<unknown>(parseRoleName(longest)).toEqual({ ok: true, value: longest });
    expect(parseRoleName(`${longest}0`)).toEqual(malformed);
  });

  test("only lowercase ASCII letters start a role, with digits and dashes allowed afterwards", () => {
    function roleResult(value: string, isAllowed: boolean): unknown {
      if (isAllowed) {
        return { ok: true, value };
      }
      return { ok: false, error: { kind: "malformed" } };
    }
    for (let code = 0; code < LATIN_1_SIZE; code += 1) {
      const character = String.fromCodePoint(code);
      const first = `${character}gym`;
      const last = `gym${character}`;
      const letter = LETTER.test(character);
      const tail = letter || DIGIT.test(character) || character === "-";
      expect<unknown>({ first, parsed: parseRoleName(first) }).toEqual({
        first,
        parsed: roleResult(first, letter),
      });
      expect<unknown>({ last, parsed: parseRoleName(last) }).toEqual({
        last,
        parsed: roleResult(last, tail),
      });
    }
  });
});
