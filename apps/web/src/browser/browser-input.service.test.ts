import { expect, test } from "bun:test";
import { BrowserInput } from "./browser-input.service.ts";

const PREFIX_BEFORE_SURROGATE = 16_383;
const UTF8_AND_BINARY_MOUSE = "\u00c3\u00a9\u001b[M \u008b!";
const OVERSIZED_PASTE = 2_097_152;

test("a delayed terminal preserves split UTF-8 and eight-bit mouse bytes in the same burst", async () => {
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
  const pendingWrites: Promise<void>[] = [input.write("éstart\n")];
  for (const character of brief) {
    pendingWrites.push(input.write(character));
  }
  pendingWrites.push(input.write("\u001b[A\r"), input.write("é"));
  const drained = input.write("\u001b[M \u008b!", { isBinary: true });
  ack.resolve();
  await Promise.all([...pendingWrites, drained]);
  const stream = received.join("");
  expect(stream).toEndWith(UTF8_AND_BINARY_MOUSE);
  const decoded = new TextDecoder().decode(
    Uint8Array.from(stream.slice(0, -UTF8_AND_BINARY_MOUSE.length), (character) => character.charCodeAt(0)),
  );
  expect(decoded).toBe(`éstart\n${brief}\u001b[A\r`);
  expect(errors).toEqual([]);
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
