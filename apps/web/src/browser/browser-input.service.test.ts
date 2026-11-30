import { expect, test } from "bun:test";
import { BrowserInput } from "./browser-input.service.ts";

const PREFIX_BEFORE_SURROGATE = 16_383;
const UTF8_AND_BINARY_MOUSE = "\u00c3\u00a9\u001b[M \u008b!";
const OVERSIZED_PASTE = 2_097_152;

test("a delayed terminal receives burst input literally, including Unicode across frame boundaries", async () => {
  const ack = Promise.withResolvers<void>();
  const received: string[] = [];
  const errors: unknown[] = [];
  const input = new BrowserInput({
    send: async (bytes: string): Promise<void> => {
      received.push(bytes);
      await ack.promise;
    },
    onError: (error: unknown): void => {
      errors.push(error);
    },
  });
  const brief = `${"x".repeat(PREFIX_BEFORE_SURROGATE)}🙂\n'quoted'; $(literal)\n`;
  const pendingWrites: Promise<void>[] = [input.write("start\n")];
  for (const character of brief) {
    pendingWrites.push(input.write(character));
  }
  const drained = input.write("\u001b[A\r");
  ack.resolve();
  await Promise.all([...pendingWrites, drained]);
  const decoded = new TextDecoder().decode(
    Uint8Array.from(received.join(""), (character) => character.charCodeAt(0)),
  );
  expect(decoded).toBe(`start\n${brief}\u001b[A\r`);
  expect(errors).toEqual([]);
});

test("legacy mouse bytes retain their eighth bit alongside UTF-8 keyboard input", async () => {
  const received: string[] = [];
  const input = new BrowserInput({
    send: (bytes: string): Promise<void> => {
      received.push(bytes);
      return Promise.resolve();
    },
    onError: (error: unknown): never => {
      throw error;
    },
  });
  const first = input.write("é");
  const second = input.write("\u001b[M \u008b!", { isBinary: true });
  await Promise.all([first, second]);
  expect(received.join("")).toBe(UTF8_AND_BINARY_MOUSE);
});

test("a failed terminal discards queued input and refuses later writes", async () => {
  const ack = Promise.withResolvers<void>();
  const received: string[] = [];
  const errors: unknown[] = [];
  const failure = new Error("terminal closed");
  const input = new BrowserInput({
    send: async (bytes: string): Promise<void> => {
      received.push(bytes);
      await ack.promise;
      throw failure;
    },
    onError: (error: unknown): void => {
      errors.push(error);
    },
  });
  const first = input.write("first");
  const drained = input.write("queued");
  ack.resolve();
  await Promise.all([first, drained]);
  await input.write("after close");
  expect(received.join("")).toBe("first");
  expect(errors).toEqual([failure]);
});

test("an oversized paste is refused before a partial command can reach the terminal", async () => {
  let received = "";
  const errors: unknown[] = [];
  const input = new BrowserInput({
    send: (bytes: string): Promise<void> => {
      received += bytes;
      return Promise.resolve();
    },
    onError: (error: unknown): void => {
      errors.push(error);
    },
  });
  await input.write("x".repeat(OVERSIZED_PASTE));
  await input.write("after refusal");
  expect(received).toBe("");
  expect(errors).toHaveLength(1);
});
