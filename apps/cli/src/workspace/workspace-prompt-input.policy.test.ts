import { expect, test } from "bun:test";
import { WorkspacePromptInput } from "./workspace-prompt-input.policy.ts";

const encoder = new TextEncoder();
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const DELETE = 127;
const BACKSPACE = 8;
const BOM = "\ufeff";

test("prompt paste markers and UTF-8 survive every split without submitting pasted controls", () => {
  const payload = `${JSON.stringify({ argv: ["echo", "é界🌍"], workDir: "/tmp/日本" }, undefined, 2)}\r\u0001d${PASTE_START}\u001b`;
  const bytes = encoder.encode(PASTE_START + payload + PASTE_END);
  for (let split = 1; split < bytes.length; split += 1) {
    const input = new WorkspacePromptInput();
    expect(input.accept(bytes.subarray(0, split)).kind).toBe("continue");
    expect(input.flush()).toBe(split === 1);
    expect(input.accept(bytes.subarray(split)).kind).toBe("continue");
    expect(input.text).toBe(payload);
    expect(input.accept(encoder.encode("\r")).kind).toBe("submit");
  }
});

test("typed prompt Unicode stays literal and backspace removes a complete Unicode character", () => {
  const input = new WorkspacePromptInput();
  for (const byte of encoder.encode(`${BOM}é界🌍`)) {
    expect(input.accept(Uint8Array.of(byte)).kind).toBe("continue");
  }
  expect(input.text).toBe(`${BOM}é界🌍`);
  input.accept(Uint8Array.of(DELETE));
  expect(input.text).toBe(`${BOM}é界`);
  input.accept(Uint8Array.of(BACKSPACE));
  expect(input.text).toBe(`${BOM}é`);
});

test("a canceled prompt consumes each entire delayed terminal unit and releases only independent input", () => {
  for (const sequence of [
    `${PASTE_START}literal\u0001d${PASTE_END}`,
    "\u001b[A",
    "\u001bOA",
    "\u001bé",
    "\u001b界",
    "\u001b🌍",
    "\u001b[<0;4;2M",
  ]) {
    const bytes = encoder.encode(sequence);
    for (let split = 1; split < bytes.length; split += 1) {
      const input = new WorkspacePromptInput();
      input.accept(bytes.subarray(0, 1));
      expect(input.flush()).toBe(true);
      const pending = input.cancelEscape();
      expect(pending).toBeDefined();
      expect(pending?.accept(bytes.subarray(1, split))).toHaveLength(0);
      expect(pending?.hasPendingInput).toBe(true);
      // Construct bytes directly: splits may fall within a Unicode character.
      const tail = new Uint8Array(bytes.length - split + encoder.encode("fresh").length);
      tail.set(bytes.subarray(split));
      tail.set(encoder.encode("fresh"), bytes.length - split);
      expect(new TextDecoder().decode(pending?.accept(tail))).toBe("fresh");
      expect(pending?.hasPendingInput).toBe(false);
      expect(input.text).toBe("");
    }
  }
});

test("a genuine canceled bare Escape admits a fresh key, chord or terminal unit intact", () => {
  for (const fresh of ["x", "\u0001d", "\u001b[A", `${PASTE_START}fresh${PASTE_END}`]) {
    const input = new WorkspacePromptInput();
    input.accept(encoder.encode("\u001b"));
    expect(input.flush()).toBe(true);
    const pending = input.cancelEscape();
    expect(pending?.accept(encoder.encode(fresh))).toEqual(encoder.encode(fresh));
  }
});

test("an active prompt retains fragmented terminal keys until the whole unit cancels it", () => {
  for (const sequence of ["\u001bx", "\u001b[A", "\u001bOA", "\u001b🌍"]) {
    const bytes = encoder.encode(sequence);
    const input = new WorkspacePromptInput();
    for (const byte of bytes.subarray(0, -1)) {
      expect(input.accept(Uint8Array.of(byte)).kind).toBe("continue");
    }
    expect(input.accept(bytes.subarray(-1)).kind).toBe("cancel");
    expect(input.text).toBe("");
  }
});

test("what a read holds after the key that ends the prompt is handed back", () => {
  for (const [typed, kind, rest] of [
    ["name\rls\r", "submit", "ls\r"],
    ["name\u001bxls\r", "cancel", "ls\r"],
    ["name\r", "submit", ""],
  ] as const) {
    const ended = new WorkspacePromptInput().accept(encoder.encode(typed));
    expect(ended.kind).toBe(kind);
    expect(new TextDecoder().decode(ended.rest)).toBe(rest);
  }
});
