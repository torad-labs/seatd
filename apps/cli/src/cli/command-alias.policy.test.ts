import { expect, test } from "bun:test";
import { parse } from "./_command-line-fixtures.ts";
import { aliasesOf, allCommandNames, canonicalNameOf, resolveCommandName } from "./command-alias.policy.ts";
import { COMMAND_SPECS } from "./command-spec.policy.ts";

const CAMEL_CASE = /[A-Z]/u;
const LOWER_KEBAB = /^[a-z]+(?:-[a-z]+)+$/u;

test("each canonical spelling resolves to the same command with the declared operand limits", () => {
  const accepted = allCommandNames();
  const legacyNames = Object.keys(COMMAND_SPECS);
  for (const [legacy, spec] of Object.entries(COMMAND_SPECS)) {
    const canonical = canonicalNameOf(legacy);
    expect(resolveCommandName(legacy)).toBe(legacy);
    expect(resolveCommandName(canonical)).toBe(legacy);
    expect(accepted).toContain(legacy);
    expect(accepted).toContain(canonical);
    const operands: string[] = [];
    for (const name of spec.operands) {
      expect(parse(canonical, ...operands), canonical).toMatchObject({
        kind: "usage",
        command: legacy,
        reason: `missing <${name}>`,
      });
      operands.push("b");
    }
  }
  const fixedArity = Object.entries(COMMAND_SPECS).filter(
    ([, spec]) => !(spec.isVariadic || spec.isOperandList),
  );
  for (const [name, spec] of fixedArity) {
    expect(parse(name, ...spec.operands, "extra"), name).toMatchObject({
      kind: "usage",
      command: name,
      reason: "unexpected argument extra",
    });
  }
  for (const legacy of legacyNames.filter((name) => CAMEL_CASE.test(name))) {
    expect(canonicalNameOf(legacy)).toMatch(LOWER_KEBAB);
    expect(aliasesOf(legacy)).toEqual([legacy]);
  }
  for (const legacy of legacyNames.filter((name) => !CAMEL_CASE.test(name))) {
    expect(canonicalNameOf(legacy)).toBe(legacy);
    expect(aliasesOf(legacy)).toEqual([]);
  }
  expect(canonicalNameOf("bypassOnFirstLaunch")).toBe("bypass-on-first-launch");
  expect(resolveCommandName("unknown-command")).toBeUndefined();
  expect(resolveCommandName("__proto__")).toBeUndefined();
});
