/** Reads the lines a bridge writes until one has `text` in it, and returns that one. */
async function readUntil(lines: AsyncIterator<string>, text: string): Promise<string> {
  const next = await lines.next();
  if (next.done === true) {
    throw new Error(`the bridge ended before writing ${text}`);
  }
  if (next.value.includes(text)) {
    return next.value;
  }
  return readUntil(lines, text);
}

export { readUntil };
