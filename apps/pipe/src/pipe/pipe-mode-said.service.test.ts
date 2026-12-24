import { expect, test } from "bun:test";
import { saidLine } from "./_pipe-mode-scene.ts";
import { createModeSaidBuffer } from "./pipe-mode-said.service.ts";

/*
 * The word a program says of its own permission mode counts only while the stream it is read from is the stream of
 * the program the record is of. Replacements can stack — a seat can have a second and a third program started while
 * the first one's output is still draining — so each program the record moves on to is owed the start of its own
 * output before a word counts again.
 */

const BYPASS = "bypassPermissions";
test("the active stream's word can be taken once even after surplus starts", () => {
  const buffer = createModeSaidBuffer();
  buffer.note(saidLine(BYPASS));
  expect(buffer.take()).toBe(BYPASS);
  expect(buffer.take()).toBeUndefined();
  buffer.restart();
  buffer.note(saidLine(BYPASS));
  expect(buffer.take()).toBe(BYPASS);
  buffer.restart();
  buffer.note(saidLine(BYPASS));
  expect(buffer.take()).toBe(BYPASS);
});

test("a replacement takes neither an unread word nor one arriving during drain", () => {
  const buffer = createModeSaidBuffer();
  buffer.note(saidLine(BYPASS));
  buffer.end();
  expect(buffer.take()).toBeUndefined();
  buffer.note(saidLine(BYPASS));
  expect(buffer.take()).toBeUndefined();
  buffer.note(saidLine(BYPASS));
  buffer.restart();
  expect(buffer.take()).toBeUndefined();
  buffer.note(saidLine(BYPASS));
  expect(buffer.take()).toBe(BYPASS);
});

test("stacked replacements ignore both predecessor streams until the newest one starts", () => {
  const buffer = createModeSaidBuffer();
  buffer.end();
  buffer.end();
  buffer.note(saidLine(BYPASS));
  expect(buffer.take()).toBeUndefined();
  buffer.restart();
  buffer.note(saidLine(BYPASS));
  expect(buffer.take()).toBeUndefined();
  buffer.restart();
  buffer.note(saidLine(BYPASS));
  expect(buffer.take()).toBe(BYPASS);
});
