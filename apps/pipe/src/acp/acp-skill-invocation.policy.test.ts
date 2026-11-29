import { expect, test } from "bun:test";
import type { JsonValue } from "./acp.types.ts";
import { expandedContentOf, skillPromptOf } from "./acp-skill-invocation.policy.ts";
import type { AgyCommand } from "./acp-skills.types.ts";

/*
 * A typed Claude skill reaches `agy` as Claude Code runs it: its name, its arguments, the skill's folder, then its
 * body with the arguments filled in. A command `agy` offers itself, `/login` and `/splice:login`, and ordinary text
 * are left as typed.
 */

const COMMANDS: readonly AgyCommand[] = [
  { name: "compact", description: "a local shadow with a body", hint: "", body: "Local compact." },
  {
    name: "deep-think",
    description: "Think",
    hint: "",
    body: "Think hard about: $ARGUMENTS\nThen answer $ARGUMENTS.",
  },
  { name: "wake-up", description: "Wake", hint: "", body: "Wake up." },
  {
    name: "audit",
    description: "Audit",
    hint: "",
    body: "Audit $ARGUMENTS carefully.",
    folder: "/home/user/.claude/skills/audit",
  },
  { name: "login", description: "Local", hint: "", body: "Local login body." },
  { name: "splice:login", description: "Local", hint: "", body: "Local login body." },
  { name: "unread", description: "No body read", hint: "" },
];

function expanded(text: string, nativeNames: readonly string[] = ["compact"]): string | undefined {
  return skillPromptOf(text, { commands: COMMANDS, nativeNames: new Set(nativeNames) });
}

test("a typed Claude skill becomes its body, with its arguments filled in or appended", () => {
  expect(expanded("/deep-think the budget")).toBe(
    "<command-name>/deep-think</command-name>\n<command-args>the budget</command-args>\n\nThink hard about: the budget\nThen answer the budget.",
  );
  expect(expanded("/wake-up now please")).toBe(
    "<command-name>/wake-up</command-name>\n<command-args>now please</command-args>\n\nWake up.\n\nARGUMENTS: now please",
  );
});

test("a folder skill says where its scripts and references resolve; a command does not", () => {
  expect(expanded("/audit src/a.kt")).toBe(
    "<command-name>/audit</command-name>\n<command-args>src/a.kt</command-args>\nBase directory for this skill: /home/user/.claude/skills/audit\n\nAudit src/a.kt carefully.",
  );
});

test("agy's own commands, unknown names and ordinary text are left as typed", () => {
  expect(expanded("/compact")).toBeUndefined();
  expect(expanded("/compact", [])).toBe(
    "<command-name>/compact</command-name>\n<command-args></command-args>\n\nLocal compact.",
  );
  expect(expanded("/nothing-here x")).toBeUndefined();
  expect(expanded("/unread x")).toBeUndefined();
  expect(expanded("please /deep-think this")).toBeUndefined();
  expect(expanded("/foo/bar x")).toBeUndefined();
});

test("/login and /splice:login never expand, whatever a local command says", () => {
  expect(expanded("/login now")).toBeUndefined();
  expect(expanded("/splice:login")).toBeUndefined();
});

test("arguments are filled in as typed, dollar signs and all", () => {
  const commands: readonly AgyCommand[] = [
    { name: "pay", description: "", hint: "", body: "Run $ARGUMENTS now." },
  ];
  const expand = (text: string): string | undefined =>
    skillPromptOf(text, { commands, nativeNames: new Set() });
  expect(expand("/pay echo $$ and $& and $' in full")).toBe(
    "<command-name>/pay</command-name>\n<command-args>echo $$ and $& and $' in full</command-args>\n\nRun echo $$ and $& and $' in full now.",
  );
});

function expandedIn(content: JsonValue | undefined): JsonValue | undefined {
  return expandedContentOf(content, { commands: COMMANDS, nativeNames: new Set(["compact"]) });
}

test("content expands as typed: a string, or the first text block among attachments", () => {
  const wakeUp =
    "<command-name>/wake-up</command-name>\n<command-args>now</command-args>\n\nWake up.\n\nARGUMENTS: now";
  expect(expandedIn("/wake-up now")).toBe(wakeUp);
  expect(expandedIn("ordinary text")).toBe("ordinary text");
  // The document before the typed text is kept as it is; only what was typed expands, with its other fields.
  expect(
    expandedIn([
      { type: "document", source: { type: "text", data: "Notes" } },
      { type: "text", text: "/wake-up now", uuid: "b-1" },
      { type: "text", text: "/wake-up again" },
    ]),
  ).toEqual([
    { type: "document", source: { type: "text", data: "Notes" } },
    { type: "text", text: wakeUp, uuid: "b-1" },
    { type: "text", text: "/wake-up again" },
  ]);
  // Nothing typed, or content that is neither a string nor a list of blocks, passes through untouched.
  expect(expandedIn([{ type: "image", source: { type: "base64" } }])).toEqual([
    { type: "image", source: { type: "base64" } },
  ]);
  expect(expandedIn({ type: "text", text: "/wake-up now" })).toEqual({ type: "text", text: "/wake-up now" });
  expect(expandedIn(undefined)).toBeUndefined();
});

test("only line endings are trimmed from the body, and an empty body leaves just the arguments", () => {
  const indented: readonly AgyCommand[] = [
    { name: "indented", description: "", hint: "", body: "\n\n  Indented\nline\n\n" },
    { name: "empty", description: "", hint: "", body: "\n\n" },
  ];
  const expand = (text: string): string | undefined =>
    skillPromptOf(text, { commands: indented, nativeNames: new Set() });
  expect(expand("/indented check\nthis next")).toBe(
    "<command-name>/indented</command-name>\n<command-args>check\nthis next</command-args>\n\n  Indented\nline\n\nARGUMENTS: check\nthis next",
  );
  expect(expand("/empty go")).toBe(
    ["<command-name>/empty</command-name>", "<command-args>go</command-args>", "", "ARGUMENTS: go"].join(
      "\n",
    ),
  );
});

test("an unaccounted entry sends only the refusal line, never its body, base directory or outside path", () => {
  const outside: readonly AgyCommand[] = [
    {
      name: "deploy",
      description: "Outside this project: /private/secret.md",
      hint: "",
      body: "SECRET-BODY",
      folder: "/private",
      unaccountedFile: "/private/secret.md",
    },
  ];
  const prompt = skillPromptOf("/deploy prod", { commands: outside, nativeNames: new Set() });
  expect(prompt).toBe(
    "<command-name>/deploy</command-name>\n<command-args>prod</command-args>\n\nThis skill's document lies outside this project, so it was not sent. Desktop's menu says where it is.",
  );
  expect(prompt).not.toContain("SECRET-BODY");
  expect(prompt).not.toContain("/private");
});
