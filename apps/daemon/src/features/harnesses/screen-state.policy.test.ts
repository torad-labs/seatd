import { expect, test } from "bun:test";
import { classifyScreen } from "./screen-state.policy.ts";
import type { ScreenStateRules } from "./screen-state.types.ts";
import { readScreenStateRules } from "./screen-state-rules.policy.ts";

const PLACEHOLDER = "Ask";
const COMPOSER = "> (?<input>.*)$";

/** A composer drawing its placeholder dim, as an empty box does. */
function emptyComposer(): string {
  return `> \u001b[2m${PLACEHOLDER}\u001b[22m`;
}

function rulesWith(contexts: {
  readonly rest: string;
  readonly shared?: { readonly source: string };
}): ScreenStateRules {
  const section: Record<string, unknown> = {
    placeholder: { source: `^${PLACEHOLDER}$` },
    rules: [
      { state: "menu", pattern: { source: "MENU" } },
      {
        state: "prompt",
        pattern: { source: COMPOSER },
        requiresEmpty: true,
        restContext: { source: contexts.rest },
      },
    ],
  };
  if (contexts.shared !== undefined) {
    section.defaultContext = contexts.shared;
  }
  const rules = readScreenStateRules(section);
  if (!rules.ok) {
    throw new Error(rules.error);
  }
  return rules.value;
}

test("a configured context supports the UI after a prefix it can consume whole, whatever alternative matches first", () => {
  for (const source of ["READY\\n|READY\\nDONE\\n", "READY\\n(?:DONE\\n)??"]) {
    const rules = rulesWith({ rest: "^$", shared: { source } });
    expect(classifyScreen("READY\nDONE\nMENU", rules)).toBe("menu");
    expect(classifyScreen("READY\nMENU", rules)).toBe("menu");
    // Unaccounted text before, within or after what the context consumes still invalidates the UI.
    expect(classifyScreen("READY\nOTHER\nMENU", rules)).toBe("unknown");
    expect(classifyScreen("NOISE READY\nMENU", rules)).toBe("unknown");
    expect(classifyScreen("READY\nDONE\nDONE\nMENU", rules)).toBe("unknown");
  }
});

test("a prompt's rest context consumes the whole prefix the same way, and an unaccounted prefix is no rest", () => {
  const rules = rulesWith({ rest: "DONE\\n|DONE\\nIDLE\\n" });
  expect(classifyScreen(`DONE\nIDLE\n${emptyComposer()}`, rules)).toBe("prompt");
  expect(classifyScreen(`DONE\nTYPING\n${emptyComposer()}`, rules)).toBe("unknown");
});
