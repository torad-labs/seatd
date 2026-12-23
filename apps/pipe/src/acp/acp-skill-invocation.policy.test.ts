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
    body: "\n\n  Think hard about: $ARGUMENTS\nThen answer $ARGUMENTS.\n\n",
  },
  { name: "wake-up", description: "Wake", hint: "", body: "Wake up." },
  { name: "login", description: "Local", hint: "", body: "Local login body." },
  { name: "splice:login", description: "Local", hint: "", body: "Local login body." },
  { name: "empty", description: "", hint: "", body: "\n\n" },
  { name: "unread", description: "No body read", hint: "" },
];

function expanded(text: string, nativeNames: readonly string[] = ["compact"]): string | undefined {
  return skillPromptOf(text, { commands: COMMANDS, nativeNames: new Set(nativeNames) });
}

test("native and reserved names override local commands; unknown or unreadable commands stay raw", () => {
  expect(expanded("/compact")).toBeUndefined();
  expect(expanded("/compact", [])).toBe(
    "<command-name>/compact</command-name>\n<command-args></command-args>\n\nLocal compact.",
  );
  expect(expanded("/nothing-here x")).toBeUndefined();
  expect(expanded("/unread x")).toBeUndefined();
  expect(expanded("/empty go")).toBe(
    ["<command-name>/empty</command-name>", "<command-args>go</command-args>", "", "ARGUMENTS: go"].join(
      "\n",
    ),
  );
  expect(expanded("please /deep-think this")).toBeUndefined();
  expect(expanded("/foo/bar x")).toBeUndefined();
  expect(expanded("/login now")).toBeUndefined();
  expect(expanded("/splice:login")).toBeUndefined();
});

function expandedIn(content: JsonValue | undefined): JsonValue | undefined {
  return expandedContentOf(content, { commands: COMMANDS, nativeNames: new Set(["compact"]) });
}

test("only the first text block expands, preserving indentation and literal arguments as in a typed string", () => {
  const args = "echo $$ and $& and $'\nin full";
  const deepThink = `<command-name>/deep-think</command-name>\n<command-args>${args}</command-args>\n\n  Think hard about: ${args}\nThen answer ${args}.`;
  const wakeUp =
    "<command-name>/wake-up</command-name>\n<command-args>now</command-args>\n\nWake up.\n\nARGUMENTS: now";
  expect(expandedIn(`/deep-think ${args}`)).toBe(deepThink);
  expect(expandedIn("/wake-up now")).toBe(wakeUp);
  expect(expandedIn("ordinary text")).toBe("ordinary text");
  // The document before the typed text is kept as it is; only what was typed expands, with its other fields.
  expect(
    expandedIn([
      { type: "document", source: { type: "text", data: "Notes" } },
      { type: "text", text: `/deep-think ${args}`, uuid: "b-1" },
      { type: "text", text: "/wake-up again" },
    ]),
  ).toEqual([
    { type: "document", source: { type: "text", data: "Notes" } },
    { type: "text", text: deepThink, uuid: "b-1" },
    { type: "text", text: "/wake-up again" },
  ]);
  // Nothing typed, or content that is neither a string nor a list of blocks, passes through untouched.
  expect(expandedIn([{ type: "image", source: { type: "base64" } }])).toEqual([
    { type: "image", source: { type: "base64" } },
  ]);
  expect(expandedIn({ type: "text", text: "/wake-up now" })).toEqual({ type: "text", text: "/wake-up now" });
  expect(expandedIn(undefined)).toBeUndefined();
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
