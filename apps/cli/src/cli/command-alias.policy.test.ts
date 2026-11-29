import { expect, test } from "bun:test";
import { parse } from "./_command-line-fixtures.ts";
import { aliasesOf, allCommandNames, canonicalNameOf, resolveCommandName } from "./command-alias.policy.ts";
import { COMMAND_SPECS } from "./command-spec.policy.ts";

const CAMEL_CASE = /[A-Z]/u;
const LOWER_KEBAB = /^[a-z]+(?:-[a-z]+)+$/u;

test("each command keeps its internal name and has a lowercase canonical spelling", () => {
  const accepted = allCommandNames();
  const legacyNames = Object.keys(COMMAND_SPECS);
  for (const legacy of legacyNames) {
    const canonical = canonicalNameOf(legacy);
    expect(resolveCommandName(legacy)).toBe(legacy);
    expect(resolveCommandName(canonical)).toBe(legacy);
    expect(accepted).toContain(legacy);
    expect(accepted).toContain(canonical);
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

test("either spelling selects the same command without consuming -h in the message text", () => {
  const legacy = parse("sendMessage", "builder-a", "hi", "-h");
  expect(legacy).toMatchObject({
    kind: "run",
    command: { name: "sendMessage", text: { kind: "words", text: "hi -h" } },
  });
  expect(parse("send-message", "builder-a", "hi", "-h")).toEqual(legacy);
  expect(parse("send-message", "builder-a", "-h")).toMatchObject({
    kind: "run",
    command: { name: "sendMessage", text: { kind: "words", text: "-h" } },
  });
});

test("help carries the JSON flag and resolves either spelling of a topic", () => {
  expect(parse("help", "--json")).toMatchObject({
    kind: "help",
    command: undefined,
    options: { isJson: true },
  });
  expect(parse("help", "send-message")).toEqual(parse("help", "sendMessage"));
  expect(parse("help", "send-message", "--json")).toMatchObject({
    kind: "help",
    command: "sendMessage",
    options: { isJson: true },
  });
  expect(parse("send-message", "--help", "--json")).toEqual(parse("help", "send-message", "--json"));
});
