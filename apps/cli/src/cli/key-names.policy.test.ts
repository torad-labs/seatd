import { expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";
import { keyBytes, keystrokesFor } from "./key-names.policy.ts";

test("a chord takes an ASCII character only, so one that upper-cases to ASCII is not the letter it turns into", () => {
  // A case fold must not turn a character into Ctrl-S (XOFF) or Ctrl-I (Tab).
  expect(reasonOf("sendKeys", "b")).toBe("missing <key>");
  for (const name of [
    "C-ß",
    "C-ı",
    "C-ſ",
    "C-é",
    "C-π",
    "M-é",
    "M-ß",
    "M-😀",
    "c-ß",
    "",
    "Hyper",
    "yes",
    "C-",
    "C-1",
    "F13",
  ]) {
    expect(keyBytes(name), name).toBeUndefined();
    expect(keystrokesFor(name), name).toBeUndefined();
    const reason = reasonOf("sendKey", "b", name);
    expect(reason, name).toStartWith(`unknown key ${name};`);
    expect(reasonOf("sendKeys", "b", "Escape", name, "Shout"), name).toBe(reason);
  }
});

test("sendKey preserves each key's bytes and adds Enter only when needed", () => {
  const valid = [
    ["Escape", "\u001b"],
    ["escape", "\u001b"],
    ["Tab", "\t"],
    ["Up", "\u001b[A"],
    ["BSpace", "\u007f"],
    ["PageDown", "\u001b[6~"],
    ["y", "y"],
    ["1", "1"],
    ["é", "é"],
    ["C-c", "\u0003"],
    ["c-C", "\u0003"],
    ["C-[", "\u001b"],
    ["M-b", "\u001bb"],
    ["C-s", "\u0013"],
    ["C-I", "\t"],
    ["M-S", "\u001bS"],
    ["C-?", "\u007f"],
    ["M- ", "\u001b "],
  ] as const;
  for (const [key, bytes] of valid) {
    expect(commandOf("sendKey", "b", key), key).toEqual({ name: "sendKey", seat: "b", key });
    expect(keyBytes(key), key).toBe(bytes);
    expect(keystrokesFor(key), key).toBe(`${bytes}\r`);
  }
  expect(keyBytes("Enter")).toBe("\r");
  expect(keystrokesFor("Enter")).toBe("\r");
});
